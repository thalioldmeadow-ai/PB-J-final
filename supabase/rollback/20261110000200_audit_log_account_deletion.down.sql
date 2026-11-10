-- Down migration for 20261110000200_audit_log_account_deletion.sql
--
-- Restores the absolute append-only rule and removes the profile-deletion
-- trigger, returning the schema to its pre-migration-11 state.
--
-- This does NOT undo a redaction that has already happened. Once an account is
-- deleted its identifiers are gone by design; restoring this migration cannot
-- bring them back. Rows redacted while the migration was applied stay redacted,
-- and the `account.deleted` system rows it wrote stay in the log as evidence.
-- Rolling back therefore re-blocks deletion for any account still referenced
-- by admin_audit_log until the migration is re-applied.
--
-- Apply only to reverse the schema change, never to "un-delete" an account.

drop trigger if exists profiles_redact_audit_references on public.profiles;
drop function if exists public.redact_account_audit_references();

create or replace function public.prevent_admin_audit_mutation()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  raise exception 'admin_audit_log_is_append_only' using errcode = 'P0001';
end;
$$;

revoke all on function public.prevent_admin_audit_mutation() from public;
