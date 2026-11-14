-- Revoke MAINTAIN from the API roles.
--
-- PostgreSQL 17 added the MAINTAIN privilege (VACUUM, ANALYZE, CLUSTER,
-- REINDEX, REFRESH MATERIALIZED VIEW, LOCK TABLE). Supabase's default grants
-- include it for anon and authenticated in schema public, so the existing
-- tables and the `postgres` default ACL both carry it. It is not needed by
-- anyone using the API:
--
--   * PostgREST exposes no maintenance verb and no DDL;
--   * the application writes through the server's service_role client, whose
--     grant is unchanged;
--   * MAINTAIN does not bypass row-level security.
--
-- What this migration cannot reach: the default ACL owned by Supabase's
-- `supabase_admin` role. The migration role (`postgres`) is not a member of
-- that role, so it cannot alter it. Tables created by `postgres` (every
-- migration in this repository) are covered by the `postgres` default ACL
-- change below; a table created by `supabase_admin` would still inherit the
-- platform grant. Keep public DDL in migrations and re-run the catalog audit
-- after any platform-created table.

revoke maintain on all tables in schema public from authenticated;
revoke maintain on all tables in schema public from anon;

alter default privileges in schema public
  revoke maintain on tables from authenticated;

alter default privileges in schema public
  revoke maintain on tables from anon;
