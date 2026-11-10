-- Account deletion versus the append-only administrator audit log.
--
-- Problem (security verification, 10 November 2026):
--   admin_audit_log.admin_user_id and admin_audit_log.target_user_id reference
--   public.profiles with ON DELETE SET NULL. Deleting an account therefore
--   UPDATEs the audit rows that mention it, and prevent_admin_audit_mutation()
--   rejected every UPDATE. auth.admin.deleteUser() consequently failed with
--   "Database error deleting user" for any account that had ever been the
--   actor or target of an administrator action.
--
-- Fix, in two parts.
--
-- 1. The append-only rule becomes precise instead of absolute. A row may never
--    be deleted, and every column that carries evidence (id, action,
--    actor_type, success, error_code, request_id, metadata, created_at, and
--    any column a later migration adds) is immutable. The four account
--    reference columns (admin_user_id, target_user_id, actor_id,
--    target_user_ref) may only be redacted, one way, from a value to NULL.
--    They can never be re-pointed at another account or repopulated, so
--    attribution cannot be forged or reattached.
--
-- 2. A BEFORE DELETE trigger on public.profiles performs that redaction before
--    the account rows disappear, and writes one `account.deleted` system row
--    recording how many audit rows were redacted. Because it runs inside the
--    delete itself, it covers every deletion path — the GoTrue admin API
--    (admin.deleteUser), a cascade from auth.users, and a direct profile
--    delete by the table owner — with no application change and no ordering
--    requirement. Rows already nulled by the foreign keys are untouched.
--
-- Guarantees:
--   * audit history is preserved: rows and all evidence columns are kept;
--   * references to the deleted account are removed, including the actor_id
--     and target_user_ref text snapshots that no foreign key covers;
--   * ordinary users still cannot read, insert, update or delete audit rows
--     (no table grant, and no RLS policy for them);
--   * redaction is never silent: the deletion writes its own system row.
--
-- Residual: the trusted service_role (and the table owner) can still redact a
-- live account's references, because it holds UPDATE and performs deletions.
-- It cannot alter evidence, repopulate a reference or delete a row.
--
-- Safe to apply alone or after 20261110000100; it touches no table, policy,
-- privilege or row. Rows already redacted by the delete are not recoverable,
-- which is the intent.

create or replace function public.prevent_admin_audit_mutation()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'admin_audit_log_is_append_only' using errcode = 'P0001';
  end if;

  -- Everything except the account references is evidence and is immutable.
  -- Comparing the two rows without the reference keys also protects columns
  -- added by later migrations.
  if (
    to_jsonb(new) - 'admin_user_id' - 'target_user_id' - 'actor_id' - 'target_user_ref'
  ) is distinct from (
    to_jsonb(old) - 'admin_user_id' - 'target_user_id' - 'actor_id' - 'target_user_ref'
  ) then
    raise exception 'admin_audit_log_is_append_only' using errcode = 'P0001';
  end if;

  -- A reference may only be cleared, never re-pointed or repopulated.
  if (new.admin_user_id  is distinct from old.admin_user_id  and new.admin_user_id  is not null)
     or (new.target_user_id is distinct from old.target_user_id and new.target_user_id is not null)
     or (new.actor_id       is distinct from old.actor_id       and new.actor_id       is not null)
     or (new.target_user_ref is distinct from old.target_user_ref and new.target_user_ref is not null)
  then
    raise exception 'admin_audit_log_is_append_only' using errcode = 'P0001';
  end if;

  return new;
end;
$$;

/**
 * Redact every audit reference to a profile that is being deleted.
 *
 * Runs as the function owner (the migration role) so it works on the GoTrue
 * cascade path, where the deleting role is not the table owner. It touches
 * only the four reference columns, leaves every evidence column intact, and
 * writes one system row so the redaction is visible in the log itself.
 */
create or replace function public.redact_account_audit_references()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_rows integer := 0;
begin
  -- Each column is cleared only when it points at the account being deleted.
  -- Deleting an actor must not erase the target of their actions, and vice
  -- versa.
  update public.admin_audit_log
     set admin_user_id = case when admin_user_id = old.id then null else admin_user_id end,
         target_user_id = case when target_user_id = old.id then null else target_user_id end,
         actor_id = case when actor_id = old.id::text then null else actor_id end,
         target_user_ref = case when target_user_ref = old.id::text then null else target_user_ref end
   where admin_user_id = old.id
      or target_user_id = old.id
      or actor_id = old.id::text
      or target_user_ref = old.id::text;

  get diagnostics v_rows = row_count;

  insert into public.admin_audit_log (actor_type, actor_id, action, success, metadata)
  values (
    'system',
    'account_deletion',
    'account.deleted',
    true,
    jsonb_build_object('audit_rows_redacted', v_rows)
  );

  return old;
end;
$$;

revoke all on function public.redact_account_audit_references() from public;

drop trigger if exists profiles_redact_audit_references on public.profiles;
create trigger profiles_redact_audit_references
  before delete on public.profiles
  for each row execute function public.redact_account_audit_references();

comment on function public.redact_account_audit_references() is
  'Before a profile is deleted, clears audit-log references to it and records one account.deleted system row.';
