# Migration rollback runbook

How to reverse a Supabase migration in this repository, what has actually been rehearsed, and
what to do when no down migration exists. Companion to `docs/database-backup-restore.md`
(restoring the database) and `supabase/README.md` (applying migrations).

## How migrations are laid out

Migrations are forward-only and applied in filename order:

```
supabase/migrations/20261103000100_schema.sql
...
supabase/migrations/20261104000500_phase6_credit_management.sql
```

A rollback lives next to them in `supabase/rollback/`, named after the migration:

```
supabase/rollback/20261104000500_phase6_credit_management.down.sql
```

`supabase/rollback/<migration-basename>.down.sql` is the convention. A migration with no
matching down file cannot be reversed by script; use the restore path at the end of this
document instead.

## What has been rehearsed

`20261104000500_phase6_credit_management.sql` has a tested down file. It is purely additive: it creates four administrator RPCs
(`admin_credit_management`, `admin_credit_user_detail`, `admin_credit_settings_update`,
`admin_credit_adjustment`) and grants `EXECUTE` to `service_role`. It creates no table, column,
policy, trigger or row, so its down migration drops exactly those four functions.

Rehearsal on 5 November 2026, on a disposable PostgreSQL 18.6 cluster created and destroyed for
the test (port 55433, no Supabase project, no production data):

| Step | Result |
|---|---|
| Migrations 1–8 applied | clean, schema fingerprint `86014a0d…` |
| Migration 9 applied | 4 functions present, fingerprint `6fe02824…`, rows unchanged (7) |
| Down migration applied | fingerprint back to `86014a0d…`, 0 functions, rows still 7 |
| App build | pass |
| App home page on rolled-back schema | HTTP 200 |
| Down migration run twice | same fingerprint both times |
| Migration 9 re-applied over its own rollback | fingerprint `6fe02824…`, 4 functions |
| Down applied again | fingerprint `86014a0d…`, rows 7 |

The fingerprint is an md5 over every table, column (type, nullability, default), function
signature, policy, trigger, constraint, index and sequence in schema `public`. Two identical
fingerprints mean the schema is byte-for-byte the same set of objects.

Evidence file: `rollback-rehearsal-local.txt` in the Gate A backup directory.

The newest migration, `20261110000200_audit_log_account_deletion.sql`, also has a rehearsed
down file. It replaces one trigger function, adds a `BEFORE DELETE` trigger on `profiles` and
adds its redaction function, so its down file drops those objects and restores the original
absolute append-only function. Rehearsal on 10 November 2026, same disposable-cluster method:

| Step | Result |
|---|---|
| Migrations 1–10 applied | clean, fingerprint `6fe02824…`, 7 rows |
| Migration 11 applied | fingerprint `2ff502a1…`, rows unchanged (7) |
| Down migration applied | fingerprint back to `6fe02824…`, rows still 7 |
| App build and home page | pass, HTTP 200 |
| Down migration run twice | same fingerprint both times |
| Migration 11 re-applied over its own rollback | fingerprint `2ff502a1…` |

Evidence: `backups/rollback-rehearsal-m11/rollback-rehearsal-local.txt`. The rehearsal script
now applies its migration-9 RPC-count assertions only when migration 9 is the newest file, and
accepts `PBJ_EVIDENCE_DIR` to choose where evidence is written. Redactions performed while the
migration was applied are not reversed by its down file.

## Procedure

### 1. Take a checkpoint first

```bash
npm run supabase:connection          # confirm which project you are pointed at
# then a fresh dump, using the documented encrypted backup procedure
```

Never roll back a migration you cannot restore from.

### 2. Rehearse on a disposable database

```bash
bash scripts/rehearse-migration-rollback.sh
```

The script builds a temporary cluster, bootstraps the minimal `auth` schema, applies every
migration except the last, snapshots the fingerprint, applies the last, runs its down
migration, and asserts the fingerprint returns to the snapshot. It then builds the app,
starts it, and requires HTTP 200 from `/`. It exits non-zero on any mismatch and cleans up
the cluster and any scratch files.

Requires `initdb`/`pg_ctl` (Postgres.app is detected automatically) and ports 55433 and 5987
free. Override with `PBJ_ROLLBACK_PORT` and `PBJ_ROLLBACK_APP_PORT`.

### 3. Apply the rollback to the target database

With the Supabase CLI linked:

```bash
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
  -f supabase/rollback/20261104000500_phase6_credit_management.down.sql
```

The connection string belongs in your shell or a password manager, never in this repository or
a chat message. The down file wraps its work in a transaction and uses `IF EXISTS`, so it is
safe to run twice.

### 4. Verify

```sql
-- the four functions must be gone
select count(*) from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and p.proname in ('admin_credit_management', 'admin_credit_user_detail',
                     'admin_credit_settings_update', 'admin_credit_adjustment');
-- expected 0

-- data must be untouched
select (select count(*) from public.wallets)
     + (select count(*) from public.credit_transactions)
     + (select count(*) from public.profiles) as rows_before_and_after;
-- expected: the same number you recorded before rolling back
```

Then check the application: `npm run build`, start the server, load `/`.

### 5. Roll forward again

Re-applying the migration over its own rollback is supported and was rehearsed:

```bash
npx supabase db push --remote    # or psql -f the migration file
```

## What breaks after this rollback, and what does not

- **Breaks:** the admin credit overview, user ledger, credit settings and credit adjustment
  routes. `server/ai/creditAdmin.ts` calls the four dropped RPCs, so those requests return an
  RPC error until the migration is re-applied. The UI surfaces this as a failed admin request.
- **Unaffected:** sign-in, profiles, wallets, journal vault storage, AI usage and the phase 5
  credit functions (`reserve_credits`, `refund_credits`, `import_legacy_wallet`,
  `admin_adjust_credits`, …), plus every row already in the database.

Rolling back is not a data rollback. It reverses schema objects only. If a migration also
changed data, its down file must say so explicitly and the run must be treated as destructive.

## When no down migration exists

Older migrations (1–8) create the schema itself, so a mechanical drop would destroy data.
For those, use the restore path:

1. Apply the encrypted dump from the Gate A backup set into a disposable cluster or new
   project (`docs/database-backup-restore.md`), confirming row counts.
2. Point the app at it, or copy the required rows forward.
3. Record in the tracker which path was used.

Writing a down file for those migrations is possible but must be reviewed object by object;
a generic "drop everything the migration created" script is unsafe once data depends on it.

## Known limits

- Only migrations 9 and 11 have rehearsed down files. Writing down files for migrations 1–8 is
  unsafe once data depends on them; use the restore path instead.
- The rehearsal bootstraps a minimal `auth` schema (users table, `auth.uid()`, the three
  Supabase roles). Hosted Supabase adds more auth objects; the rehearsal proves the public
  schema and functions, not platform internals.
- The app boot check is a real server start and an HTTP 200 on `/`. It does not exercise
  Supabase HTTP calls, because the rehearsal cluster is not exposed through PostgREST.

## Migration 12 — `20261110000300_revoke_maintain.sql` (applied 14 Nov 2026)

Revokes PostgreSQL 17's `MAINTAIN` from `authenticated` and `anon` on every public table and from
the `postgres` default ACL. Its down file grants `MAINTAIN` back to `authenticated` on the
existing tables and restores both roles in the default ACL (`anon` still holds no table grant).

Rehearsed 10 November 2026 on PostgreSQL 18.6 (PGlite) with a simulated platform baseline —
`MAINTAIN` granted to `authenticated` on a table, both roles in the default ACL, plus a view and a
materialized view to prove `ALL TABLES IN SCHEMA` does not choke on them. 16/16 checks: the
migration removes `MAINTAIN` for both roles and from the default ACL while leaving `SELECT` and
`INSERT` untouched; rows are unchanged; the down file restores both, the other privileges and the
rows; running the down file twice is safe.

`scripts/rehearse-migration-rollback.sh` cannot prove this migration: its fingerprint covers
tables, columns, functions, policies, triggers, constraints, indexes and sequences — **not ACLs**
— so a grant-only change yields an identical fingerprint and the harness reports
`schema_changed_by_migration = no`. That is a harness limitation, recorded here; the privilege
rehearsal above is the evidence for migration 12. Extending the fingerprint to include
`relacl`/`pg_default_acl` would make the harness able to prove privilege migrations.

## Migration 14 — `20261118000100_harden_privilege_defaults.sql` (prepared 17 Nov 2026)

Privilege-only. It revokes `EXECUTE` from `PUBLIC`, `anon` and `authenticated` on every existing
function in `public`, re-grants `service_role` explicitly, re-grants `authenticated` only
`public.is_admin()`, rewrites the `postgres` default ACL for functions, sequences and tables, and
revokes `UPDATE`/`DELETE` on `public.vault_sync_operations` from `authenticated`.

Its down file (`supabase/rollback/20261118000100_harden_privilege_defaults.down.sql`) **restores the
privilege-escalation state**: `EXECUTE` on every function for `anon` and `authenticated`, full
sequence access for both, the `anon` table default, `INSERT/UPDATE/DELETE` defaults for
`authenticated`, and ledger `UPDATE`/`DELETE`. It is marked unsafe in the file header and must only
be applied to a disposable project during a rehearsal. No data is touched by either direction.

Rehearsed locally on 17 November 2026 with Supabase's platform default ACLs simulated before the
chain (`npm run stage86:hardening:test`, 69 checks): all 14 migrations apply, the pre-hardening leak
is reproduced, the matrix is correct afterwards, the migration is idempotent, the down file restores
the prior grants and defaults, and re-applying the up file restores the hardening with no row
change. `scripts/rehearse-migration-rollback.sh` cannot prove it: its fingerprint covers tables,
columns, functions, policies, triggers, constraints, indexes and sequences, **not ACLs**, so a
grant-only migration reports `schema_changed_by_migration = no`. That is the same harness limitation
recorded for migration 12; the privilege rehearsal is the evidence.

### History bookkeeping for migration 14

The history row is not removed by the down file. After applying the down file:

```bash
npx supabase migration repair --status reverted 20261118000100 \
  --remote="$SUPABASE_DB_URL" --yes
```

That deletes only the `version` row (verified on CLI 3.0.0 against a throwaway cluster); it does not
run SQL. Never delete or insert history rows by hand, and never pass a bare `--remote` from this
checkout — `supabase/.temp/project-ref` holds the production ref, so the URL must be explicit.
Re-applying the up migration afterwards needs the same `--status applied` row again, or the next
`db push`/runner run will consider it pending.

## Known limits (updated for migration 14)

- Only migrations 9, 10, 11, 12, 13 and 14 have down files. Migrations 1–8 create the data-bearing
  schema; use the restore path.
- The `supabase_admin` default ACL is outside the migration role's control; objects created by that
  role still inherit Supabase's platform grants. Keep public DDL in migrations and re-run
  `npm run security:rls-catalog` afterwards.
- PostgreSQL re-applies the built-in `PUBLIC EXECUTE` to a newly created function even when the
  default ACL has no `PUBLIC` entry. Keep the per-function `revoke all … from public` convention;
  the static audit enforces it.
