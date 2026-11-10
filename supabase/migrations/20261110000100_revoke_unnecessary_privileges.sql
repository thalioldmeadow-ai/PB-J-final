-- Revoke privileges the authenticated role never needs.
--
-- Supabase's default table grants hand `authenticated` TRUNCATE, REFERENCES and
-- TRIGGER alongside SELECT. Phase 1 revoked INSERT/UPDATE/DELETE on the
-- financial tables but left these three. They matter because:
--
--   * RLS does not apply to TRUNCATE, so a reachable TRUNCATE would bypass every
--     policy and empty a table;
--   * REFERENCES is only needed to create a foreign key, and TRIGGER only to
--     create a trigger. End users never do either.
--
-- PostgREST exposes no TRUNCATE verb and no DDL, so this is a defence-in-depth
-- change, not a fix for a currently reachable path. The application performs
-- every write through the server's service-role client, which keeps its grants.
--
-- Safe and reversible: no policy, table, function or row is touched. The paired
-- down file restores exactly these three privileges if ever required.

revoke truncate, references, trigger on all tables in schema public from authenticated;

-- Apply the same rule to tables created later by the migration owner, so a new
-- table cannot silently reintroduce the privileges.
alter default privileges in schema public
  revoke truncate, references, trigger on tables from authenticated;

-- Anonymous visitors were stripped of all table privileges in Phase 1. Assert it
-- again here so a default-privilege change cannot quietly restore access.
revoke truncate, references, trigger on all tables in schema public from anon;

alter default privileges in schema public
  revoke truncate, references, trigger on tables from anon;
