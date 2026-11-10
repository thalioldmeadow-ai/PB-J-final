# Hosted Supabase backup and restore

**Status:** backup is complete and verified — `pg_dump`/`pg_dumpall` schema, data and roles,
plus a row-level JSON export. **Only the restore rehearsal into a disposable project is
outstanding** (tracker task 2.13).

- **Project:** `hiigecnrtnvhtfkkoqln` (`PB&J`, West EU / Ireland), PostgreSQL 17.11
- **Backup time:** 5 November 2026
- **Client:** `pg_dump`/`pg_dumpall` 18.6 (Postgres.app) — a newer client dumping an older
  server is the supported direction; every dump completed with exit 0
- **Archives:**
  - `supabase-pgdump.tar.gz.enc` — primary: schema, data and roles (`pg_dump` 18.6)
  - `supabase-full.tar.gz.enc` — row-level JSON export with per-table SHA-256 manifest
  - `supabase-database.tar.gz.enc` — earliest partial PostgREST export, kept for provenance
- **Keychain services:** `pbj-gate-a-supabase-pgdump-20261105T052703Z`,
  `pbj-gate-a-supabase-full-20261105T052703Z`, `pbj-gate-a-supabase-20261105T052703Z`
- **Keychain account:** the macOS login account (`$USER`)

The hosted database was **not** reset, restored, migrated or modified. No `db reset`,
`db push` or restore command was run against it.

## Fresh pre-migration-10 backup (10 November 2026)

Taken read-only through the same session pooler, before migrations 10 and 11 are applied.

- **Staging directory:** `backups/pre-migration-10-20261110T230110Z/` (0700, files 0600)
- **Archive:** `backups/pre-migration-10-20261110T230110Z.tar.gz.enc` (38,240 bytes,
  AES-256-CBC/PBKDF2, 310,000 iterations)
- **Keychain service:** `pbj-pre-migration-10-pgdump-20261110T230110Z`; account is the macOS
  login user
- **Contents:** 20 public `CREATE TABLE`, 27 auth `CREATE TABLE`, 20 public `COPY` blocks,
  3 auth `COPY` blocks (`auth.users`, `auth.identities`, `auth.mfa_factors`, 9 bcrypt hashes),
  16 `CREATE ROLE`, plus `SHA256SUMS`
- **Verification:** every completion marker present (`roles.sql` has none by `pg_dumpall`
  design), decrypt readback byte-identical, all five SHA-256 checksums verified
- **Restore rehearsal:** PASS in a disposable PostgreSQL 18.6 cluster — 20/20 public tables,
  33/33 functions, 9/9 triggers, 14/14 policies, RLS 20/20, 25 foreign keys with 0 orphan
  rows, and row parity with hosted (profiles 9, admin_audit_log 4, wallets 9, credit_requests
  12, credit_transactions 26, subscriptions 9, credit_actions 4, credit_plans 2, ai_settings 1;
  `auth.users` 9, `auth.identities` 9, `auth.mfa_factors` 0)

Reproduce with the same `pg_dump`/`pg_dumpall` sequence below, then `tar` + `openssl enc` and a
`security find-generic-password` readback. Do not print the key or the password.

This backup was the rollback point for the 10 November 2026 application of migrations 10 and
11. It was re-verified (Keychain key present, decrypt readback identical, all checksums OK)
immediately before the change, and both migrations then applied without error.

## Connection path

The direct host `db.hiigecnrtnvhtfkkoqln.supabase.co` publishes **IPv6 only**; this network
cannot reach it. Use the session pooler:

```text
host: aws-0-eu-west-1.pooler.supabase.com
port: 5432            # session mode — not 6543 (transaction mode), which breaks dumps
user: postgres.hiigecnrtnvhtfkkoqln
db:   postgres
sslmode: require
```

The password lives in the local `.env` as `SUPABASE_DB_PASSWORD`. The application never
reads that variable; it exists only for backup tooling. Never commit or print it.

## What the backup contains

| File | Contents | Verified |
|---|---|---|
| `schema.public.sql` | 20 tables, 33 functions, 9 triggers, 14 RLS policies, 20 tables with RLS enabled, 25 foreign keys | `CREATE TABLE` = 20 |
| `schema.auth.sql` | Auth schema DDL | non-empty, complete marker |
| `data.public.sql` | COPY data for all 20 public tables, 12 rows | 20 COPY blocks, 12 rows |
| `data.auth.sql` | `auth.users`, `auth.identities`, `auth.mfa_factors` — 2 rows, **bcrypt password hash included** | 3 COPY blocks, 1 hash |
| `roles.sql` | 16 cluster roles | 16 `CREATE ROLE` |

Every plain-format file ends with the `PostgreSQL database dump complete` marker. The
archive holds 5 files; decrypt-readback reproduced 5 files, 20 tables, 20 COPY blocks and the
bcrypt hash. Row counts match the independent JSON export (public 12, auth 2).

Public table rows: `profiles` 1, `admin_audit_log` 2, `credit_actions` 4, `credit_plans` 2,
`subscriptions` 1, `wallets` 1, `ai_settings` 1; the other 13 tables are empty.

## What is not included

- **Storage objects**, realtime state and the `vault` schema.
- **Auth sessions, refresh tokens and audit log entries** — excluded deliberately.
- **A tested restore.** Nothing has been replayed into a disposable project yet.

## Reproduce the backup

```bash
cd /Users/188961/Downloads/remix-planbelievejournal
export PATH="/Applications/Postgres.app/Contents/Versions/latest/bin:$PATH"
export PGHOST=aws-0-eu-west-1.pooler.supabase.com PGPORT=5432 \
       PGUSER=postgres.hiigecnrtnvhtfkkoqln PGDATABASE=postgres PGSSLMODE=require
export PGPASSWORD="$(grep -E '^SUPABASE_DB_PASSWORD=' .env | head -1 | cut -d= -f2- | sed -E 's/^"//; s/"$//')"

pg_dump   --schema-only --no-owner --no-privileges --schema=public      -f schema.public.sql
pg_dump   --schema-only --no-owner --no-privileges --schema=auth        -f schema.auth.sql
pg_dump   --data-only   --no-owner               --schema=public        -f data.public.sql
pg_dump   --data-only --table=auth.users --table=auth.identities \
          --table=auth.mfa_factors                                      -f data.auth.sql
pg_dumpall --roles-only                                                 -f roles.sql
unset PGPASSWORD
```

Plain format already uses `COPY`; there is no `--use-copy` flag (that one belongs to the
Supabase CLI). `--role-only` also belongs to the CLI — use `pg_dumpall --roles-only`.

The row-level JSON export is separate and needs no Postgres client:

```bash
SUPABASE_DB_PASSWORD="..." PBJ_DUMP_DIR=/secure/empty/dir node scripts/dump-supabase-full.mjs
```

Encrypt either staging directory with AES-256-CBC/PBKDF2 (310,000 iterations) and keep the
key in the Keychain, never beside the archive.

## Restore into a disposable project

Use a **new** project or a local Postgres. Never restore over the production project.

1. Create the `auth`, `storage` and extension scaffolding that the platform normally
   provides (or restore into a project that already has it).
2. Apply `roles.sql` if the target lacks those roles.
3. Apply `schema.public.sql`, then `schema.auth.sql`.
4. Load `data.public.sql` and `data.auth.sql` (COPY format, so use `psql -f`).
5. Compare every table count with the JSON manifest; treat any mismatch as a failed restore.
6. Recompute derived counters only through reviewed procedures, never by editing rows.

Expect noise from Supabase-managed ownership and grants; the dumps use `--no-owner
--no-privileges` for that reason.

## Remaining gap

Only the restore rehearsal is open. `pg_dump` 18.6, `psql` and a local server are now
available from Postgres.app, so the rehearsal can run locally without Docker, or against a
second free Supabase project. Do not point it at `hiigecnrtnvhtfkkoqln`.

## Verified restore rehearsal (5 November 2026)

The encrypted `pg_dump` set was restored end to end into a **disposable** PostgreSQL 18.6 cluster
(`initdb` in a temp directory, listening on `127.0.0.1:55432`), then destroyed. No Supabase
project, production database or credential was touched. Evidence: `restore-rehearsal-local.txt`.

Sequence that works, and why:

1. `roles.sql` first. Restore as a superuser **named `supabase_admin`**, because the dump runs
   `SET ROLE supabase_admin` and grants privileges as that role. `role "postgres" already exists`
   is expected and harmless.
2. `DROP SCHEMA public CASCADE` in the fresh database before restoring, because the dump contains
   its own `CREATE SCHEMA public`.
3. `schema.public.sql`, then `schema.auth.sql`. The `auth` triggers call `public.handle_new_user()`,
   so public functions must exist first; the first public pass therefore reports
   `schema "auth" does not exist` for a few objects.
4. Replay `schema.public.sql` and `schema.auth.sql` once more to create the cross-schema
   constraints and triggers that failed in the first pass. Duplicate-object errors are expected.
5. `data.auth.sql` and `data.public.sql` under `SET session_replication_role = replica`. The signup
   trigger raises `free_plan_not_configured` while `credit_plans` is still empty, and `profiles`
   references `auth.users`, so ordinary ordered inserts cannot work. This is the same effect as
   `pg_restore --disable-triggers`.

Verified result: 20/20 public tables, 33/33 functions, 9/9 triggers, 14/14 policies, RLS on
20/20, 25/25 foreign keys, 12/12 public rows, `auth.users` 1, `auth.identities` 1, one bcrypt
hash, `auth.mfa_factors` 0, and 0 orphan rows across all 25 foreign keys.

Known gap: the dump does not carry Supabase's platform-level table grants, so `anon` and
`authenticated` hold no table privileges in a bare cluster. After restoring into a new Supabase
project, re-apply the default privileges (`GRANT` on the public tables plus `ALTER DEFAULT
PRIVILEGES`) before pointing the app at it, and re-enable the API roles in the dashboard.
