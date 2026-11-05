-- Rollback for 20261104000500_phase6_credit_management.sql
--
-- That migration is purely additive: it creates four administrator RPCs and grants
-- EXECUTE on them to service_role. No table, column, policy, trigger or row is touched,
-- so the reverse is dropping exactly those four functions (the grants disappear with
-- them). Nothing here deletes or rewrites credit, wallet, audit or usage data.
--
-- Effect on the running app: server/ai/creditAdmin.ts calls these RPCs, so the admin
-- credit overview, user ledger, settings and adjustment routes return an RPC error until
-- the migration is re-applied. Everything else keeps working, because the underlying
-- tables and the phase 5 credit functions are left untouched.
--
-- Safe to run more than once (IF EXISTS), and safe to re-apply the migration afterwards.

begin;

drop function if exists public.admin_credit_adjustment(
  uuid, text, text, uuid, numeric, text, text
);
drop function if exists public.admin_credit_settings_update(
  uuid, text, text, jsonb, jsonb, text
);
drop function if exists public.admin_credit_user_detail(uuid, integer);
drop function if exists public.admin_credit_management(text, integer, integer);

commit;
