-- Down migration for 20261118000100_harden_privilege_defaults.sql
--
-- UNSAFE ON A SHARED DATABASE. This restores the Supabase platform defaults the
-- up migration removed: EXECUTE on every public function for anon and
-- authenticated, full sequence access for both roles, and UPDATE/DELETE on the
-- sync ledger. That is the privilege-escalation state Stage 8.6 found, so apply
-- it only to a disposable project during a rehearsal, never to a project that
-- holds real accounts.
--
-- There is no data to restore: the up migration changes privileges only.

-- Functions: back to "every API role may execute everything in schema public".
revoke execute on all functions in schema public from public;
grant execute on all functions in schema public to anon, authenticated;

alter default privileges in schema public
  revoke execute on functions from public;
alter default privileges in schema public
  grant execute on functions to anon, authenticated;

-- Sequences: both API roles regain the platform grant.
grant all on all sequences in schema public to anon, authenticated;

alter default privileges in schema public
  grant all on sequences to anon, authenticated;

-- Tables: anonymous regains the platform default (it held no grant on the
-- existing tables, which Phase 1 revoked, so only the default is restored).
alter default privileges in schema public
  grant all on tables to anon;

-- Signed-in users regain default row-write grants on future tables and the two
-- privileges on the existing sync ledger.
alter default privileges in schema public
  grant insert, update, delete on tables to authenticated;

grant update, delete on public.vault_sync_operations to authenticated;

comment on function public.is_admin() is
  'True when auth.uid() is in public.admin_users. SECURITY DEFINER; answers only for the caller.';
