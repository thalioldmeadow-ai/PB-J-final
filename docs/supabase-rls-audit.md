# Read-only Supabase RLS verification procedure

Status: **not yet run against the live project.** The Stage 8.2 attempt could not connect because no
`SUPABASE_DB_URL` or database password is present in `.env`, and the regional poolers timed out.
Nothing here changes hosted policies, runs migrations, or reads secrets.

Last recorded live evidence (10 November 2026 catalog / Stage 7.3 tests):

- 20 public tables, RLS enabled on all 20.
- 14 policies, 0 catalog failures.
- Two-account isolation 40/40; account lifecycle 40/40.

Re-run this procedure before launch after any migration or policy change.

## Access needed (owner approval)

Use **one** of:

1. **Dedicated read-only role (preferred).** Create it once in the Supabase SQL editor. This is a
   hosted change and needs approval; do not paste its password anywhere except a password manager.

   ```sql
   create role pbj_rls_auditor login password '<from-password-manager>'
     nosuperuser nocreatedb nocreaterole noinherit;
   grant connect on database postgres to pbj_rls_auditor;
   grant usage on schema public to pbj_rls_auditor;
   grant select on all tables in schema public to pbj_rls_auditor;
   grant select on all sequences in schema public to pbj_rls_auditor;
   alter role pbj_rls_auditor set default_transaction_read_only = on;
   ```

   Then set `SUPABASE_DB_URL` to the **session pooler** URL for that role in `.env` (never commit
   it) and run `npm run security:rls-catalog`.

2. **Existing Postgres connection** with `SUPABASE_DB_URL` (session pooler) and read-only intent.
   The catalog script itself sets `default_transaction_read_only=on`.

Do **not** use the service-role key for this audit, and do not print the URL or password.

## Procedure

Run each block inside a transaction that ends with `ROLLBACK`. Set the two test user ids locally
(from `profiles`) and never paste them into a report.

```sql
begin;
set local statement_timeout = '30s';
set local default_transaction_read_only = on;

-- 1. RLS is enabled everywhere and policies exist.
select c.relname, c.relrowsecurity
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r'
order by c.relname;

select schemaname, tablename, policyname, cmd, roles, qual, with_check
from pg_policies where schemaname = 'public'
order by tablename, policyname;

-- 2. No anonymous table privileges; authenticated has only intended grants.
select grantee, table_name, privilege_type
from information_schema.role_table_grants
where table_schema = 'public' and grantee in ('anon','authenticated')
order by grantee, table_name, privilege_type;

-- 3. Administrator tables are not reachable by ordinary users.
select has_table_privilege('authenticated', 'public.admin_users', 'select') as auth_admin_users,
       has_table_privilege('authenticated', 'public.admin_audit', 'select') as auth_admin_audit;

-- 4. Profile / wallet / subscription / credits / usage / journal isolation.
-- Repeat with user B's id and compare: own rows > 0, other user's rows = 0.
set local role authenticated;
select set_config('request.jwt.claims',
  json_build_object('sub', '<USER_A_UUID>', 'role', 'authenticated')::text, true);

select count(*) as own_profile from public.profiles where id = '<USER_A_UUID>';
select count(*) as own_wallet from public.wallets where user_id = '<USER_A_UUID>';
select count(*) as own_subscription from public.subscriptions where user_id = '<USER_A_UUID>';
select count(*) as own_credit_tx from public.credit_transactions where user_id = '<USER_A_UUID>';
select count(*) as own_usage from public.ai_usage_events where user_id = '<USER_A_UUID>';
select count(*) as own_vault from public.vault_records where user_id = '<USER_A_UUID>';

select count(*) as other_profile from public.profiles where id = '<USER_B_UUID>';
select count(*) as other_wallet from public.wallets where user_id = '<USER_B_UUID>';
select count(*) as other_vault from public.vault_records where user_id = '<USER_B_UUID>';
reset role;

-- 5. Service-role-only mutations: authenticated must have no EXECUTE on financial/admin RPCs.
select p.proname,
       has_function_privilege('authenticated', p.oid, 'execute') as auth_can_execute,
       has_function_privilege('service_role', p.oid, 'execute') as service_can_execute
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and (p.proname like 'admin_%' or p.proname like '%credit%' or p.proname like '%wallet%')
order by p.proname;

-- 6. Account-deletion cascades: every per-user table should follow profiles.
select conrelid::regclass as child_table, confrelid::regclass as parent_table, confdeltype
from pg_constraint
where contype = 'f' and confrelid = 'public.profiles'::regclass
order by 1;

rollback;
```

Expected:

| Check | Expected |
|---|---|
| RLS enabled | every public table `true` |
| Policies | 14; select-own for profile/wallet/subscription/credits/usage/vault; admin/audit service-role only |
| `anon` grants | none on public tables |
| `authenticated` grants | `SELECT` only where a read-own policy exists; no `INSERT/UPDATE/DELETE` outside RLS-governed own rows |
| Admin tables | `auth_admin_users=false`, `auth_admin_audit=false` |
| Own vs other | own counts ≥ 1 for the test user; other user's counts 0 |
| RPCs | `auth_can_execute=false`; `service_can_execute=true` for admin/financial functions |
| Cascades | per-user tables reference `profiles` with `confdeltype='c'` (cascade) or an audited deletion path |

Notes:

- `set local role authenticated` requires the connecting role to be a member or superuser. A
  dedicated read-only login may not be able to switch roles; in that case have the owner run the
  role-impersonation block, or create a separate non-superuser test path. Reading the catalog alone
  still verifies policies and grants.
- If `auth.uid()` returns null, confirm the project defines it from `request.jwt.claims`; otherwise
  use the project's documented test pattern.
- A zero row count can mean "blocked by RLS" or "no data". Confirm the test user actually has a row
  as the owner/service role before judging isolation.
- Do not insert, update or delete anything; every block is read-only and rolled back.

## Catalog-only alternative

`npm run security:rls-catalog` compares the live catalog with the 12 migration files and needs only a
read-only connection. It reports table/policy/privilege mismatches without printing credentials. If
it cannot connect, record that as a blocker rather than inferring RLS is correct.

## What remains outstanding

- A live run of this procedure after adding the read-only URL/role.
- A Supabase restore into a disposable project (tracker 2.13).
- Re-running the two-account hosted suite after any policy or migration change.
