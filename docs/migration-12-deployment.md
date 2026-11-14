# Migration 12 deployment — revoke `MAINTAIN`

**Date:** 14 November 2026 · **Project:** `hiigecnrtnvhtfkkoqln` (PostgreSQL 17.11, session pooler)
**Migration:** `supabase/migrations/20261110000300_revoke_maintain.sql`
**Result:** applied; hosted `MAINTAIN` is gone for `authenticated` and `anon`; rollback available.

## 1. Backup taken first

| Item | Value |
|---|---|
| Staging directory | `backups/pre-migration-12-20261114T052703Z/` |
| Archive | `backups/pre-migration-12-20261114T052703Z.tar.gz.enc` (40,512 bytes) |
| SHA-256 | `3a51584335dc6f2548f99bb3f968f7e61d6e3a664b848682c65b35e950acfb7f` |
| Keychain service | `pbj-pre-migration-12-pgdump-20261114T052703Z` |
| Contents | `schema.sql`, `data.public-auth.sql`, `roles.sql`, `privileges.sql`, `SHA256SUMS` |
| Readback | archive decrypted, extracted and every checksum verified |

The role and ACL snapshots were taken with the `pg` driver, not `pg_dumpall`/`psql COPY`: both of
those stall on this project's session pooler. `roles.sql` is therefore a role-attribute CSV, not
replayable DDL; role passwords and platform grants remain Supabase-managed. `privileges.sql` is
the pre-migration ACL record the verification diff is measured against.

## 2. Applied in a single transaction

```bash
psql "$PBJ_DB_URL" -v ON_ERROR_STOP=1 --single-transaction \
  -f supabase/migrations/20261110000300_revoke_maintain.sql
```

Output: `REVOKE`, `REVOKE`, `ALTER DEFAULT PRIVILEGES`, `ALTER DEFAULT PRIVILEGES`.
History row recorded separately (the CLI `migration repair` ordering problem from migration 10
still applies): `version=20261110000300`, `name=revoke_maintain`, one statement, 1,378 bytes.
`schema_migrations` is now 12 rows.

## 3. Hosted verification (measured, read-only afterwards)

| Check | Before | After |
|---|---|---|
| `MAINTAIN` for `authenticated` on public tables | 18 | **0** |
| `MAINTAIN` for `anon` on public tables | 0 | **0** |
| `MAINTAIN` in the `postgres` default ACL | `anon`, `authenticated` | **absent** (`service_role` kept) |
| `MAINTAIN` in the `supabase_admin` default ACL | present | present (not alterable by `postgres`) |
| `authenticated` SELECT tables | 10 | 10 |
| `authenticated` INSERT tables | 1 | 1 |
| `service_role` TRUNCATE tables | 19 | 19 |
| auth users / profiles / wallets / admin rows | 2 / 2 / 2 / 1 | 2 / 2 / 2 / 1 |
| audit rows | 41 | 41 (during the run; probes added rows earlier) |
| balances | 100 / 100 | 100 / 100 |

`npm run security:rls-catalog` after the migration: 20 tables, 14 policies, **0 failed checks**.

## 4. Rollback

`supabase/rollback/20261110000300_revoke_maintain.down.sql` restores `MAINTAIN` to
`authenticated` on the existing tables and to both roles in the `postgres` default ACL (`anon`
keeps no table grant). Rehearsed 16/16 on PostgreSQL 18.6 with a simulated platform baseline,
including a view and a materialized view; the down file is repeatable. Not applied.
`scripts/rehearse-migration-rollback.sh` cannot prove a grant-only migration because its
fingerprint excludes ACLs — see `docs/migration-rollback.md`.

## 5. Residual and follow-ups

- `supabase_admin`'s default ACL still grants `MAINTAIN` to `anon`/`authenticated`. `postgres` is
  not a member of that role and cannot change it. Only a table created by `supabase_admin` would
  inherit it; keep public DDL in migrations.
- The action-prices route (`POST /api/ai/admin/credits/settings`) accepts unknown action keys with
  a 200 and writes an audit "success" row for a no-op. No configuration changed (verified against
  `credit_actions`/`credit_plans`), but rejecting unknown keys is a hardening follow-up.
- Invalid-body admin probes wrote audit attempt/result rows; the log is append-only and those rows
  are legitimate probe evidence.
