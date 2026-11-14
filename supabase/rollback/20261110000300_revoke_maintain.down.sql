-- Down migration for 20261110000300_revoke_maintain.sql
--
-- Restores the pre-migration state exactly:
--   * authenticated had MAINTAIN on the existing public tables;
--   * anon had no MAINTAIN on any table (Phase 1 revoked all of its table
--     privileges), only in the default ACL for future tables.
--
-- Safe to run twice.

grant maintain on all tables in schema public to authenticated;

alter default privileges in schema public
  grant maintain on tables to authenticated;

alter default privileges in schema public
  grant maintain on tables to anon;
