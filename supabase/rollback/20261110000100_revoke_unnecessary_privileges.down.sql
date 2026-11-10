-- Down migration for 20261110000100_revoke_unnecessary_privileges.sql
--
-- Restores the Supabase default privileges this migration removed from the
-- authenticated role. Nothing in the application needs them: end users cannot
-- create foreign keys or triggers, and every table write goes through the
-- service-role client. Apply only if a later, deliberate change depends on them.
--
-- Anonymous is intentionally NOT re-granted anything: Phase 1 already removed
-- all of its table privileges, so the prior state for anon is "none".

grant truncate, references, trigger on all tables in schema public to authenticated;

alter default privileges in schema public
  grant truncate, references, trigger on tables to authenticated;
