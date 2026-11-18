-- Stage 8.6: close the platform default-ACL gaps found on a fresh Supabase project.
--
-- Problem.
--   Supabase's platform default ACL (defaclrole = postgres, schema public) grants
--   EXECUTE on every new function directly to `anon` and `authenticated`, and
--   grants rwU on every new sequence to the same two roles. Earlier migrations
--   ended each function with `revoke all ... from public`, which removes the
--   *PUBLIC* pseudo-role grant but leaves those direct role grants in place.
--
--   The result on a fresh project is that every SECURITY DEFINER RPC is callable
--   by an anonymous or signed-in PostgREST session, including
--   apply_revenuecat_event (self-granted Plus), import_legacy_wallet (balance
--   overwrite), admin_credit_settings_update (pricing), record_admin_audit
--   (audit forgery) and is_admin_for (administrator enumeration). Local PGlite
--   replays never showed this because a plain PostgreSQL cluster has no such
--   default ACL.
--
--   The same default ACL also gave `authenticated` UPDATE and DELETE on
--   public.vault_sync_operations, contradicting the append-only ledger design.
--
-- Fix.
--   * Revoke EXECUTE from PUBLIC, anon and authenticated on every existing
--     function in schema public, then re-grant only what is justified.
--   * Revoke those roles from the `postgres` default ACL for functions, so a
--     future function starts with no API-role access.
--   * Grant the service role explicitly rather than relying on the platform
--     default, so the server's RPCs survive a default-ACL change.
--   * Revoke all sequence privileges from anon/authenticated, existing and
--     default. Sequences are only used by server-side inserts.
--   * Revoke all default table privileges from anon, and INSERT/UPDATE/DELETE
--     (plus the DDL-ish privileges already revoked in migrations 10 and 12)
--     from authenticated's default ACL. Future tables must grant their access
--     explicitly in the migration that creates them. The project already does
--     this for every table and new table (see 20261117000100).
--   * Revoke UPDATE and DELETE on public.vault_sync_operations from
--     authenticated: the ledger is select + insert only, and a retried push
--     must not be able to rewrite or erase an idempotency record.
--
-- What is intentionally preserved.
--   * service_role keeps (and is explicitly granted) everything it needs: it is
--     the server's identity and the only caller of the financial and admin RPCs.
--   * `authenticated` keeps EXECUTE on public.is_admin(). It is the one
--     user-callable function: SECURITY DEFINER, but it answers only for
--     auth.uid() and returns a boolean about the caller's own membership, so it
--     leaks nothing about other accounts and mutates nothing. The two-account
--     verification script calls it with a real signed-in session.
--   * No table grant is changed on existing tables apart from the sync ledger;
--     anon already held none and authenticated's grants are the designed ones.
--
-- Not reachable from here: the `supabase_admin` default ACL. The migration role
-- (`postgres`) is not a member of `supabase_admin`, so it cannot alter that
-- role's defaults. Objects created by `supabase_admin` in schema public would
-- still inherit the platform grant. Keep public DDL in these migrations, which
-- run as `postgres`, and re-run `npm run security:rls-catalog` after any
-- platform-created object.
--
-- Safe to re-run. Every statement is a revoke or an idempotent grant, no table,
-- row, policy or function body is touched, and nothing here adds or removes an
-- object. A caller that still holds a live PostgREST token cannot regain these
-- privileges without a new grant.

-- ------------------------------------------------------- existing functions
revoke execute on all functions in schema public from public;
revoke execute on all functions in schema public from anon, authenticated;

-- The service role calls every financial, admin and provisioning RPC. Grant it
-- explicitly instead of depending on the platform default ACL.
grant execute on all functions in schema public to service_role;

-- The only justified API-role grant: the caller's own administrator flag.
grant execute on function public.is_admin() to authenticated;

-- ------------------------------------------------------- future functions
alter default privileges in schema public
  revoke execute on functions from public;

alter default privileges in schema public
  revoke execute on functions from anon, authenticated;

alter default privileges in schema public
  grant execute on functions to service_role;

-- -------------------------------------------------------------- sequences
-- Serial/identity columns are written by the service role and by the table
-- owner. Neither API role needs SELECT, UPDATE or USAGE on a sequence.
revoke all on all sequences in schema public from anon, authenticated;

alter default privileges in schema public
  revoke all on sequences from anon, authenticated;

-- ----------------------------------------------------------------- tables
-- Anonymous visitors get nothing, now and for future tables.
alter default privileges in schema public
  revoke all on tables from anon;

-- Signed-in users keep read-only default access (RLS still decides the rows);
-- every write must be granted deliberately by the migration that creates the
-- table. Without this, a future server-written table would silently inherit
-- INSERT/UPDATE/DELETE for authenticated, exactly as the sync ledger did.
alter default privileges in schema public
  revoke insert, update, delete on tables from authenticated;

-- ------------------------------------------------------- append-only ledger
-- Migration 13 granted select and insert. The platform default added UPDATE and
-- DELETE, which the two owner policies do not govern (there is no UPDATE or
-- DELETE policy, so RLS answered "no rows" rather than a privilege error, but
-- the catalog no longer matched the design and a future policy would have made
-- the ledger mutable).
revoke update, delete on public.vault_sync_operations from authenticated;

comment on function public.is_admin() is
  'True when auth.uid() is in public.admin_users. SECURITY DEFINER; answers only for the caller. The only function executable by authenticated.';
