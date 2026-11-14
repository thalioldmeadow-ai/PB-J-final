# Migration 10 deployment package

**Approved and applied to the hosted project on 10 November 2026, starting immediately after
the 23:26:53Z pre-change snapshot.** Project `hiigecnrtnvhtfkkoqln`, PostgreSQL 17.11, session
pooler `aws-0-eu-west-1.pooler.supabase.com:5432`.

Deployment result: migrations 10 and 11 applied in that order, each in its own
`psql --single-transaction -v ON_ERROR_STOP=1` session; both versions were present in
`supabase_migrations.schema_migrations` before the 23:31Z verification run. Hosted catalog
audit 12/12 checks pass; two-account audit 39/39 with 20/20 table probes; local suites 28/28,
58/58 plus 30/30 admin, 27/27 deletion; hosted account deletion verified with a disposable
account. No rollback was needed.

Migrations in scope:

| Order | File | State |
|---|---|---|
| 10 | `supabase/migrations/20261110000100_revoke_unnecessary_privileges.sql` | **applied** 10 Nov 2026 |
| 11 | `supabase/migrations/20261110000200_audit_log_account_deletion.sql` | **applied** 10 Nov 2026 |

## 1. Hosted pre-state (measured, read-only)

Read on 10 November 2026 through a read-only psql session; no write was issued.

| Item | Value |
|---|---|
| `supabase_migrations.schema_migrations` | 9 rows: `20261103000100` … `20261104000500`; both 10 and 11 absent |
| Public tables | 20, all `relrowsecurity = true`, `relforcerowsecurity = false` |
| Public functions / triggers / policies | 33 / 9 / 14 |
| Foreign keys on `admin_audit_log` | `admin_user_id`, `target_user_id` → `profiles(id)` `ON DELETE SET NULL` |
| Append-only trigger | `admin_audit_log_append_only BEFORE DELETE OR UPDATE` |
| `authenticated` grants | TRUNCATE + REFERENCES + TRIGGER on 18 tables; SELECT where intended; writes only `vault_records` and `profiles(display_name, age_band, settings, updated_at)` |
| `anon` grants | none |
| Default ACL, schema `public` | two grantors: `postgres` and `supabase_admin`; both include TRUNCATE/REFERENCES/TRIGGER and MAINTAIN for `anon`/`authenticated` |
| Rows | profiles 9, wallets 9, subscriptions 9, credit_requests 12, credit_transactions 26, admin_audit_log 4, ai_settings 1, admin_users 0, vault_records 0 |
| Auth users | 9 (7 audit fixtures + `thalioldmeadow@gmail.com`, `thalioldmeadow@outlook.com`) |
| Audit references blocking deletion | 2 `credits.adjust` rows: admin `e2c953c1…`, target `f952dad5…` (the two `pbj.*.mutation.mwb6fw44@example.com` fixtures) |

This is exactly the expected pre-migration-10 state: migration 10 not applied, privileged
grants still present, append-only rule still absolute.

## 2. Migration 10 review

### Correctness

- `revoke truncate, references, trigger on all tables in schema public from authenticated` —
  valid; revoking a privilege that is not granted is a no-op, so it also succeeds on the two
  phase-5 tables that never had the grant.
- The `anon` statements are no-ops (`anon` holds no table privileges) and are kept as an
  assertion; harmless and idempotent.
- No table, row, function, policy, trigger or sequence is touched. No `DROP`, no data change.

### Rollback fidelity

`supabase/rollback/20261110000100_revoke_unnecessary_privileges.down.sql` re-grants
TRUNCATE/REFERENCES/TRIGGER on all existing `public` tables to `authenticated` and restores the
same three privileges in the `postgres` default ACL for future tables. It correctly leaves
`anon` at none, which is the prior state. Both directions are idempotent.

### Application dependencies

None. Ordinary users never create foreign keys or triggers, PostgREST exposes no TRUNCATE or
DDL, and every write goes through the server's `service_role` client, whose grants are
unchanged. `vault_records` INSERT/UPDATE/DELETE and the column-level `profiles` UPDATE are
untouched.

### Future-table inheritance — one real caveat

`alter default privileges in schema public ...` without `FOR ROLE` changes the default ACL of
the **executing role only**, which is `postgres`. All 20 current tables are owned by
`postgres`, and every migration is applied as `postgres`, so future tables created by the
migration path inherit the correct permissions. However, Supabase also stores a separate
default ACL **for `supabase_admin`** that still grants TRUNCATE/REFERENCES/TRIGGER to
`authenticated`. Any table created by `supabase_admin` (for example through a platform path
rather than these migrations) would still receive them. The migration cannot change that ACL
unless it is run by a role allowed to `ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin`.
Mitigation: keep all `public` DDL in migrations (true today), and re-run the catalog audit after
any platform-created table. A follow-up can add an explicit
`for role supabase_admin` revoke if the platform permits it.

### Residual privilege not covered

`authenticated` and `anon` also hold `MAINTAIN` on public tables from the default ACL.
`MAINTAIN` permits VACUUM/ANALYZE/CLUSTER/REINDEX/REFRESH MATERIALIZED VIEW/LOCK TABLE — no row
read or write, and no RLS bypass — so it is not a data-exposure path. It is not revoked by
migration 10; treat it as a separate defence-in-depth follow-up rather than a blocker.

### Migration history consistency

The history table exists and contains exactly the nine applied migrations, so it is accurate
today. Applying migration 10 with `psql` does **not** write history; record it afterwards with
`npx supabase migration repair --status applied <version>` (writes history only, runs no SQL)
or leave a documented manual record. Do **not** run `npx supabase db push` for this change: it
would apply every pending file (10 and 11) and can rewrite history in ways that are harder to
audit than one reviewed file at a time.

## 3. Migration 11 (account deletion fix) — see `docs/account-deletion.md`

Schema-only, additive, and independent of migration 10: it replaces one trigger function,
adds a SECURITY DEFINER trigger function plus a `BEFORE DELETE` trigger on `profiles`, and
touches no row. Verified locally with disposable accounts: 27/27 checks, including full
cleanup, evidence-preserving redaction, `account.deleted` tombstones, one-way references,
service-role restrictions and authenticated denial. Rollback rehearsed; redactions it has
already performed are not reversible by design.

Applying 11 is what actually lifts the hosted deletion blocker. Applying 10 alone leaves
account deletion broken.

## 4. Backup taken before any change

Fresh encrypted backup: `backups/pre-migration-10-20261110T230110Z/`, archive
`backups/pre-migration-10-20261110T230110Z.tar.gz.enc` (38,240 bytes), Keychain service
`pbj-pre-migration-10-pgdump-20261110T230110Z` (account: the macOS login user).

| File | Contents | Verified |
|---|---|---|
| `schema.public.sql` | 20 `CREATE TABLE public.…` | completion marker present |
| `schema.auth.sql` | 27 auth tables | completion marker present |
| `data.public.sql` | 20 `COPY` blocks, 12 non-empty tables | marker + counts match hosted |
| `data.auth.sql` | `auth.users`, `auth.identities`, `auth.mfa_factors`, 9 bcrypt hashes | marker present |
| `roles.sql` | 16 `CREATE ROLE` | restore rehearsal loaded it (pg_dumpall writes no completion marker) |
| `SHA256SUMS` | per-file SHA-256 | all five verified after decrypt readback |

Decrypt readback of the archive was byte-identical to the staging directory and every checksum
matched. A full restore rehearsal into a disposable local PostgreSQL 18 cluster passed:
20/20 public tables, 33/33 functions, 9/9 triggers, 14/14 policies, RLS on 20/20, 25 foreign
keys with **0 orphan rows**, and exact row parity with the source (profiles 9, admin_audit_log
4, wallets 9, credit_requests 12, credit_transactions 26, subscriptions 9, credit_actions 4,
credit_plans 2, ai_settings 1; `auth.users` 9, `auth.identities` 9, `auth.mfa_factors` 0).

Restore procedure (unchanged, proven): create a disposable target, load `roles.sql`, recreate
`public`, apply `schema.public.sql` → `schema.auth.sql` → `schema.public.sql` again, then load
`data.auth.sql` and `data.public.sql` with `SET session_replication_role = replica`, and compare
every table count with the source before declaring success.

## 5. Exact proposed changes (not executed)

1. Apply migration 10 in its own transaction:
   ```bash
   psql "$PBJ_DB_URL" -v ON_ERROR_STOP=1 --single-transaction \
     -f supabase/migrations/20261110000100_revoke_unnecessary_privileges.sql
   ```
2. Apply migration 11 in its own transaction:
   ```bash
   psql "$PBJ_DB_URL" -v ON_ERROR_STOP=1 --single-transaction \
     -f supabase/migrations/20261110000200_audit_log_account_deletion.sql
   ```
3. Record history (no SQL is re-run):
   ```bash
   npx supabase migration repair --status applied 20261110000100 20261110000200
   ```
4. Verify with the commands in section 7.
5. **Done 10 Nov 2026, after separate approval:** the two disposable fixture accounts
   (`pbj.admin.mutation.mwb6fw44@example.com`, `pbj.mutation.mwb6fw44@example.com`) were deleted
   through the GoTrue admin API. Both audit rows were preserved with their evidence intact and
   every reference field redacted, and two `account.deleted` tombstones were written; accounts
   went from 9 to 7 and no residual reference or administrator row remains. The two real test
   accounts were untouched.

`$PBJ_DB_URL` is the session-pooler URL for this project. `SUPABASE_DB_URL` is **not** set in
`.env`; only `SUPABASE_DB_PASSWORD` is present, and the audit script builds the pooler
connection from it without printing either value.

## 6. Rollback

Migration 11 first (it is the newest), then 10:

```bash
psql "$PBJ_DB_URL" -v ON_ERROR_STOP=1 --single-transaction \
  -f supabase/rollback/20261110000200_audit_log_account_deletion.down.sql
psql "$PBJ_DB_URL" -v ON_ERROR_STOP=1 --single-transaction \
  -f supabase/rollback/20261110000100_revoke_unnecessary_privileges.down.sql
npx supabase migration repair --status reverted 20261110000200 20261110000100
```

- 11's down file drops the trigger/function, restores the absolute append-only rule, and does
  not undo redactions already performed. Deletion is re-blocked until it is re-applied.
- 10's down file restores TRUNCATE/REFERENCES/TRIGGER to `authenticated` on existing tables and
  in the `postgres` default ACL; `anon` stays at none.
- Rehearsed on a disposable cluster: 11's down returns the schema fingerprint from
  `2ff502a1…` to `6fe02824…`, rows unchanged (7), app builds and serves HTTP 200, the down file
  is repeatable and the migration re-applies cleanly. Evidence:
  `backups/rollback-rehearsal-m11/rollback-rehearsal-local.txt`.

## 7. Post-deployment verification

| Command | Expected |
|---|---|
| `npm run security:rls-catalog` | exit 0; **“Authenticated role holds no TRUNCATE privilege” = PASS** (currently FAIL); 20 tables inspected; all other checks unchanged and passing |
| `npm run accounts:rls` | 39 checks, 0 failed, 0 blocked; 20/20 table probes pass (needs `npm run dev` on port 3000) |
| `npm run security:test` | 30/30 admin checks and 58/58 RLS/database checks, exit 0 |
| `npm run supabase:test` | 28/28 checks, 0 failed, 11 migration files apply |

Additional local proof already obtained: `npm run accounts:deletion:test` → 27/27.

## 8. Risks and open items

- Until 11 is applied, deletion stays blocked on hosted; until 10 is applied, `authenticated`
  keeps RLS-exempt TRUNCATE (not reachable through PostgREST).
- The `supabase_admin` default ACL keeps granting the three privileges to tables it creates.
- `MAINTAIN` remains granted to `authenticated`/`anon` by both default ACLs.
- `psql` application bypasses CLI history unless step 3 is run; the history table is accurate
  now, and the repair keeps it accurate.
- Migration 11's redaction is irreversible; a mistaken profile deletion needs the verified
  backup, not a rollback.
- `service_role`/owner can redact references of a live account (trusted identities only).
- Pre-existing, unrelated: `npm run ai:admin:analytics:test` fails because its fixtures are
  seeded relative to `now()` while its ranges are pinned to 4 November 2026. It fails
  identically with migration 11 removed (13/44 vs 14/44), so it is not a regression from this
  work and does not affect the four deployment checks.

## 9. Approval and execution record

Approved and executed in order: migration 10, migration 11, history recording, then the four
verification commands. Results are in the header of this document and in the deployment report.

Deleting the two `pbj.*.mutation.*` fixture accounts was **not** included and remains a
separate data change requiring its own approval. No administrator access, `AI_ADMIN_TOKEN`,
email, RevenueCat or AI provider configuration was touched, and `supabase db push` was not
used.

History note: the Supabase CLI refused the `--remote` flag ordering, so the two history rows
were written directly (`version`, `name`, `statements`) rather than via
`supabase migration repair`; `statements` was backfilled with the migration file contents so
the rows match the shape of the earlier nine.
