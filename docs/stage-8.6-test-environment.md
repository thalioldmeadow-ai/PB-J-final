# Stage 8.6 disposable Supabase test environment

**Status:** executed. Migrations 1–15 were applied to `PBJ-Stage86-Test` on 18 Nov 2026 through the
guarded runner, all 15 scenarios ran on 18–19 Nov 2026, and the project was left with 0 auth users and
0 public rows. Supabase authentication settings, SMTP, DNS and platform ACLs were never changed, and
no production project was contacted.

This stage uses a **separate disposable Supabase project**. The existing project that serves the
production-connected app is out of bounds. The test project must be deleted or kept inert after the
exercise; it must never become the production project.

## Isolation contract

The test configuration is deliberately stricter than the normal development `.env`:

- The only accepted file is `.env.stage86-test` (or another `.env.stage86-*` explicitly selected with
  `STAGE86_ENV_FILE`). The loader never reads `.env`.
- Filling `.env.stage86-test.example` is a manual, explicit step. A missing file fails with a copy
  instruction instead of falling back to development credentials.
- Before loading, every inherited `SUPABASE_*`, `VITE_SUPABASE_*`, `APP_ORIGIN`, `DATA_DIR`, `PORT`
  and `NODE_ENV` value is cleared. Values come only from the selected test file.
- `STAGE86_TEST_PROJECT=true`, `STAGE86_TEST_PROJECT_REF` and `STAGE86_TEST_PROJECT_URL` must agree
  with each other and with `SUPABASE_URL`.
- The known production ref (`hiigecnrtnvhtfkkoqln`, public metadata recorded in
  `docs/security-verification.md`) is refused. `STAGE86_PRODUCTION_PROJECT_REF` is a second deny
  check for the current production ref.
- `APP_ORIGIN` must be loopback, and `DATA_DIR` must stay under `.stage86/`. The app cannot be pointed
  at the real `data/` directory.
- `PORT` must be an explicit non-3000 port; the documented value is `3200`.
- `NODE_ENV=production` is refused.
- `.env.stage86-test`, `.stage86/` and synthetic test files are gitignored. The example file contains
  placeholders only.

The app's normal `.env` loader was also changed to do nothing when `STAGE86_TEST_PROJECT=true`, so a
validated test process cannot have its target overwritten by a stray `.env` at startup.
- Vite also uses `.stage86` as its env directory for the test process, so the root `.env` cannot
  supply production `VITE_SUPABASE_*` values to the browser/admin bundle.

### Confirmation before any target operation

`stage86:check` and `stage86:serve` print the selected project URL, ref, app origin, data directory and
port. Any command that can read or write the hosted test database must call the same guard and repeat
the exact URL in `STAGE86_CONFIRM_TARGET`; a saved env file cannot satisfy its own confirmation.

```bash
# Offline: no network, no database operation
npm run stage86:check

# Still offline; requires exact confirmation
STAGE86_CONFIRM_TARGET="https://<test-ref>.supabase.co" npm run stage86:check -- --confirm

# Confirmed local app only; does not apply migrations
STAGE86_CONFIRM_TARGET="https://<test-ref>.supabase.co" npm run stage86:serve
```

Do not put the confirmation value in `.env.stage86-test`; it is intentionally caller-supplied for one
command. The guard reports variable presence, never key values.

## Required environment variables

Create `.env.stage86-test` from `.env.stage86-test.example` and fill only values from the disposable
project. Keep the file mode `600`.

| Variable | Required | Secret | Purpose |
| --- | --- | --- | --- |
| `STAGE86_TEST_PROJECT` | yes | no | Must be exactly `true`; enables the test guard. |
| `STAGE86_TEST_PROJECT_REF` | yes | no | The 20-character test project ref. |
| `STAGE86_TEST_PROJECT_URL` | yes | no | Exact `https://<ref>.supabase.co`; must match `SUPABASE_URL`. |
| `STAGE86_PRODUCTION_PROJECT_REF` | yes in the example | no | Deny check for the production ref. |
| `NODE_ENV` | yes | no | `test`; production is refused. |
| `PORT` | yes | no | `3200` in the example; never 3000. |
| `DATA_DIR` | yes | no | `.stage86/data`; must stay under `.stage86/`. |
| `APP_ORIGIN` | yes | no | Loopback origin, e.g. `http://127.0.0.1:3200`. |
| `SUPABASE_AUTH_ENABLED` | yes | no | Must be `true` for sync tests. |
| `SUPABASE_URL` | yes | no | Test project URL; exact match to the marker. |
| `SUPABASE_ANON_KEY` | yes | yes | Test project publishable/anon key, server and admin UI. |
| `SUPABASE_SERVICE_ROLE_KEY` | yes | **yes** | Test project service role, server only; never browser/git. |
| `VITE_SUPABASE_URL` | yes for admin UI | no | Same test URL; inlined at build time. |
| `VITE_SUPABASE_ANON_KEY` | yes for admin UI | no | Same anon key; public by design. |
| `SUPABASE_JWKS_URL` | optional | no | Auth verification metadata; use the test ref. |
| `SUPABASE_JWT_ISSUER` | optional | no | Test project issuer. |
| `SUPABASE_JWT_AUDIENCE` | optional | no | Normally `authenticated`. |
| `SUPABASE_DB_URL` | only migration/preflight commands | **yes** | Direct `db.<ref>.supabase.co` or a project-scoped session pooler URL. |
| `SUPABASE_DB_PASSWORD` | optional alternative | **yes** | Used only to build a migration connection; no value is printed. |
| `SUPABASE_ACCESS_TOKEN` | optional CLI use | **yes** | Keep out of the app runtime and preferably out of the file. |
| `STAGE86_CONFIRM_TARGET` | per confirmed command | no | Exact URL; supplied on the command line, not saved. |

The loader requires the three server Supabase values and rejects placeholders, identical anon/service
keys, a mismatched ref, a production ref, a non-loopback origin, a real `data/` directory and a
production runtime. `stage86:check --db` additionally requires `SUPABASE_DB_URL`.

## Migration preparation

### Sequence

Apply in filename order, exactly as the repository sorts them. The chain has **15** files:

| # | Migration | Purpose | Rollback |
| --- | --- | --- | --- |
| 1 | `20261103000100_schema.sql` | Profiles, credits, wallets, subscriptions, usage and `vault_records`; foreign keys to `auth.users`/`profiles`. | No mechanical down; restore the dump. |
| 2 | `20261103000200_seed.sql` | Credit actions/plans seed. | Data-only; restore or re-seed. |
| 3 | `20261103000300_functions.sql` | RPCs, triggers, credit functions and account provisioning. | No mechanical down. |
| 4 | `20261103000400_rls.sql` | RLS enablement, grants and owner policies, including four `vault_records` policies. | No mechanical down. |
| 5 | `20261104000100_phase3_admin_security.sql` | Admin membership, audit log and append-only protection. | No mechanical down. |
| 6 | `20261104000200_phase5_credits.sql` | Credit ledger invariants and reconciliation. | No mechanical down. |
| 7 | `20261104000300_phase6_admin_overview.sql` | Admin overview RPCs. | No mechanical down. |
| 8 | `20261104000400_phase6_usage_analytics.sql` | Usage analytics objects. | No mechanical down. |
| 9 | `20261104000500_phase6_credit_management.sql` | Admin credit-management RPCs. | `20261104000500_phase6_credit_management.down.sql` |
| 10 | `20261110000100_revoke_unnecessary_privileges.sql` | Revoke TRUNCATE/REFERENCES/TRIGGER. | `20261110000100_…down.sql` |
| 11 | `20261110000200_audit_log_account_deletion.sql` | Redaction/account-deletion trigger. | `20261110000200_…down.sql` |
| 12 | `20261110000300_revoke_maintain.sql` | Revoke PostgreSQL MAINTAIN. | `20261110000300_…down.sql` |
| 13 | `20261117000100_personal_data_sync.sql` | Stage 8.5 sync support tables, constraints, grants and owner RLS. | `20261117000100_personal_data_sync.down.sql` |
| 14 | `20261118000100_harden_privilege_defaults.sql` | Revokes the platform default-ACL grants from `anon`/`authenticated`, keeps only `is_admin()` user-callable, re-grants the service role explicitly, and makes the sync ledger append-only in the catalog. | `20261118000100_…down.sql` (unsafe: restores the escalation state) |
| 15 | `20261119000100_device_revocation.sql` | Adds the nullable `vault_devices.revoked_at` and a partial index for the active-device list. Metadata only; no new grant or policy. | `20261119000100_device_revocation.down.sql` (drops the column and index only) |

Migrations 1–8 intentionally have no mechanical down file because they create the data-bearing
schema; restoring the verified dump is the rollback. Do not invent drop scripts for them.

### Review of migration 13

`20261117000100_personal_data_sync.sql` is additive and does not alter `vault_records`.

- `vault_key_wraps`: PK `(user_id, method, key_version)`, method check
  (`recovery|passphrase`), key-version check, recovery/passphrase KDF constraint, FK
  `auth.users(id) ON DELETE CASCADE`.
- `vault_devices`: PK `(user_id, device_id)`, key-version check, FK cascade.
- `vault_sync_operations`: PK `(user_id, operation_id)`, revision check, FK cascade, index on
  `(user_id, created_at desc)`.
- RLS is enabled on all three. Ten owner policies use `auth.uid() = user_id`; there are no anon
  policies. `authenticated` gets select/insert/update/delete on wraps and devices, but only
  select/insert on the append-only operation ledger. Anon grants are revoked.
- No functions, triggers or `SECURITY DEFINER` objects are added by this migration.
- The rollback drops only the three new tables; it does not drop `vault_records`.

The FKs intentionally point at `auth.users`, while the pre-existing `vault_records` points at
`profiles`. Both cascade from the auth identity. This is compatible because the account provisioning
trigger creates the profile before normal app writes, and the local cascade test deletes the auth user
and observes every row removed. Review this convention before adding future sync tables; do not add a
second ownership root.

### Review of migration 14

`20261118000100_harden_privilege_defaults.sql` exists because a plain PostgreSQL cluster and the
hosted project disagreed. Supabase's platform default ACL grants `EXECUTE` on every new function
directly to `anon` and `authenticated`, plus `rwU` on every new sequence. The earlier migrations end
each function with `revoke all … from public`, which removes the `PUBLIC` pseudo-role grant but not
those direct role grants. On a fresh project that left every `SECURITY DEFINER` RPC callable by an
anonymous or signed-in PostgREST session, including `apply_revenuecat_event`,
`import_legacy_wallet`, `admin_credit_settings_update`, `record_admin_audit` and `is_admin_for`.
The same default also added `UPDATE`/`DELETE` on `vault_sync_operations` for `authenticated`.

What migration 14 changes:

| Statement | Effect |
| --- | --- |
| `revoke execute on all functions … from public, anon, authenticated` | closes existing RPCs |
| `grant execute on all functions … to service_role` | the server never depends on a platform default again |
| `grant execute on function public.is_admin() to authenticated` | the single justified API-role grant |
| `alter default privileges … revoke execute on functions …` | future functions get no direct anon/authenticated grant |
| `revoke all on all sequences …` + default revoke | neither API role can read, advance or reset a sequence |
| `alter default privileges … revoke all on tables from anon` | future tables grant anonymous nothing |
| `alter default privileges … revoke insert, update, delete on tables from authenticated` | future tables are read-only by default; writes must be granted deliberately |
| `revoke update, delete on public.vault_sync_operations from authenticated` | the ledger is select + insert only, matching its two policies |

`is_admin()` is retained deliberately. It is `SECURITY DEFINER` but answers only for `auth.uid()` and
returns a boolean about the caller's own membership, so it leaks nothing about another account and
mutates nothing. It is the function `scripts/verify-two-account-rls.ts` calls with a real signed-in
session, and `security:rls-catalog` asserts it stays callable. No other function has an API-role
grant.

Two limits are recorded rather than hidden:

- PostgreSQL cannot express "PUBLIC has no EXECUTE" in a materialised function default ACL, so a
  newly created function still inherits the built-in `PUBLIC` grant. Every migration in this
  repository therefore pairs a new function with `revoke all … from public`; the static audit
  (`stage86:migrations:audit`) fails if that pairing is missing, and `security:rls-catalog` fails if
  any public function is anon-executable.
- The `supabase_admin` default ACL cannot be altered by `postgres` (not a member). A table or
  function created by that role still inherits the platform grant. Keep public DDL in migrations and
  re-run the catalog audit after any platform-created object.

### Local migration evidence

```bash
npm run stage86:migrations:audit     # 92 static checks, no network
npm run stage86:migrations:test      # 27 checks on embedded PostgreSQL, no network
npm run stage86:hardening:test       # 69 privilege checks with Supabase's default ACL simulated
npm run stage86:runner:test          # 50 checks: per-file transactions, abort, resume, group SQL, group 13/14 boundary under the platform default ACL
npm run security:test                # existing full migration/RLS replay
```

The Stage 8.6 test applies all 15 migrations to a fresh embedded schema, checks the composite keys,
foreign-key delete rules, RLS, policy counts, grants, RLS on `vault_records`, synthetic insert/delete
cascade, and the rollback.

The hardening suite is the one that reproduces hosting: it installs Supabase's platform default ACLs
before the chain, proves the leak exists at that point, then applies all 15 files and verifies the
full function matrix (anon none, `authenticated` = `is_admin` only, `service_role` = every function),
the table matrix, sequence privileges, RLS owner isolation, the append-only ledger, the escalation
denials, the legitimate service-role RPCs, the future-object defaults, the down file and a re-run.
Neither suite proves the hosted project's Postgres version or the `supabase_admin` default ACL.

## Migration history

The installed client is Supabase CLI **3.0.0** (`node_modules/@supabase/cli-darwin-arm64`). Its
migration history is created and owned by the CLI, not by this repository. Verified by running the
installed binary against a throwaway local cluster:

```sql
create schema if not exists supabase_migrations;
create table if not exists supabase_migrations.schema_migrations (
  version text not null primary key
);
alter table supabase_migrations.schema_migrations add column if not exists statements text[];
alter table supabase_migrations.schema_migrations add column if not exists name text;
```

Final shape: `version text NOT NULL PRIMARY KEY`, `statements text[] NULL`, `name text NULL`.
A row holds the 14-digit filename prefix; `name` and `statements` are backfilled by the CLI from the
local file at `supabase/migrations/<version>_<name>.sql` (statement count equals the file's
statements, comments excluded). There is no `inserted_at` column, no `dirty` flag and no checksum.

**Never write this table by hand.** The supported writer is:

```bash
npx supabase migration repair --status applied <version...> --remote="$SUPABASE_DB_URL" --yes
```

Verified behaviour of that command on CLI 3.0.0:

| Property | Result |
| --- | --- |
| Creates the schema and table if absent | yes (idempotent `IF NOT EXISTS`) |
| Runs migration SQL | **no** — history only |
| Backfills `name` and `statements` from the local file | yes |
| Repeatable for an already-recorded version | yes (upsert on `version`) |
| Non-interactive use | requires `--yes`; without it the CLI refuses and changes nothing |
| `--status reverted <version>` | deletes that version row |
| Target syntax | `--remote=<postgres:// URL>` (the older `--db-url` flag is deprecated in v4) |

`migration repair` does **not** verify which project the URL points at. The target guard in
`scripts/stage86/target.ts` and the identity re-check in the runner are the only ref checks; the CLI
will happily write history to whatever database the URL names. Never run a bare `--remote` from this
checkout: `supabase/.temp/project-ref` currently holds the **production** ref
(`hiigecnrtnvhtfkkoqln`), so a bare `--remote` resolves to production. Either pass the URL
explicitly as shown, or run `npx supabase unlink` first.

### Apply only after approval

Do not run any of this yet. The chain is executed by `scripts/stage86/apply-migrations.ts`, which
(`psql` is not installed for this project):

- validates the disposable target through the same guard as `stage86:check` and refuses the
  production ref;
- reads the connected identity (`current_user`, `current_database()`, server address, port, version)
  and re-reads it **before every file**, aborting if it changed (pooler/failover switch);
- applies each file in its own transaction, one file per statement batch, stopping at the first
  error and rolling that file back;
- records the committed version through the CLI's `migration repair` (never a manual insert);
- verifies the group after each group of files (1–4, 5–6, 7–9, 10–12, 13, 14);
- skips versions already in the history, so a rerun resumes rather than duplicating;
- refuses an ambiguous state: history present but containing unknown versions, or public tables
  present with no history at all.

Exact sequence:

```bash
# 0. Offline preflight
npm run stage86:check
npm run stage86:migrations:audit        # 92 static checks
npm run stage86:migrations:test         # 27 embedded-PostgreSQL checks
npm run stage86:hardening:test          # 69 privilege checks with the platform ACL simulated
npm run stage86:runner:test             # 47 runner/verification checks

# 1. Read-only plan against the disposable project
STAGE86_CONFIRM_TARGET="https://bzexlprowonjnlofbetm.supabase.co" npm run stage86:migrate:plan
#    prints identity, history row count, public table count, pending versions, role presence

# 2. Apply (one file per transaction, stops on first error)
STAGE86_CONFIRM_TARGET="https://bzexlprowonjnlofbetm.supabase.co" npm run stage86:migrate:apply

# 3. Prove the CLI agrees and will not reapply anything (read-only)
set -a; . ./.env.stage86-test; set +a   # stage86 values are exported; the CLI target stays explicit
npx supabase migration list --remote="$SUPABASE_DB_URL"
npx supabase db push --dry-run --remote="$SUPABASE_DB_URL"
#    expect all 15 versions in both columns, then "Remote database is up to date."
```

If step 2 stops, fix the cause and re-run the same command. It reads the history first and resumes at
the first unrecorded version; committed files are not repeated. Do not run `supabase db push` without
`--dry-run`: with an empty history it would apply every file itself and write history in one run that
is harder to audit, and with a partially recorded history it can attempt already-applied files.

A recorded version is trusted, not re-verified by the CLI. If a history row was written while the SQL
actually failed, that version must be removed with `migration repair --status reverted <version>` and
re-applied; the group verification above exists to catch that state early.

### Read-only preflight queries

Run these against the disposable project after applying, and capture the output as evidence:

```sql
select tablename, rowsecurity
  from pg_tables
 where schemaname = 'public'
   and tablename in ('vault_key_wraps', 'vault_devices', 'vault_sync_operations');

select table_name, column_name, data_type, is_nullable
  from information_schema.columns
 where table_schema = 'public'
   and table_name in ('vault_key_wraps', 'vault_devices', 'vault_sync_operations')
 order by table_name, ordinal_position;

select conname, contype, pg_get_constraintdef(oid)
  from pg_constraint
 where conrelid in (
   'public.vault_key_wraps'::regclass,
   'public.vault_devices'::regclass,
   'public.vault_sync_operations'::regclass
 )
 order by conrelid::regclass::text, conname;

select tablename, policyname, cmd, roles
  from pg_policies
 where schemaname = 'public'
   and tablename like 'vault_%'
 order by tablename, policyname;

select grantee, table_name, privilege_type
  from information_schema.role_table_grants
 where table_schema = 'public'
   and table_name in ('vault_key_wraps', 'vault_devices', 'vault_sync_operations')
   and grantee in ('anon', 'authenticated')
 order by table_name, grantee, privilege_type;

-- Migration 14: no public function may be anon-executable, and only is_admin()
-- may be executable by authenticated.
select p.proname, pg_get_function_identity_arguments(p.oid) as args,
       has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated,
       has_function_privilege('service_role', p.oid, 'EXECUTE') as service_role
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
 order by p.proname;

-- Migration 14: the default ACL for new objects, per owning role.
select d.defaclrole::regrole as owner, d.defaclobjtype as objtype,
       coalesce(r.rolname, 'PUBLIC') as grantee, a.privilege_type
  from pg_default_acl d
  join pg_namespace n on n.oid = d.defaclnamespace
  cross join lateral aclexplode(d.defaclacl) a
  left join pg_roles r on r.oid = a.grantee
 where n.nspname = 'public'
 order by 1, 2, 3, 4;

-- Migration 14: sequence privileges for the API roles.
select c.relname, has_sequence_privilege('anon', c.oid, 'USAGE') as anon,
       has_sequence_privilege('authenticated', c.oid, 'USAGE') as authenticated
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and c.relkind = 'S';
```

Migration-history queries (read-only, run after apply):

```sql
select column_name, data_type, is_nullable, ordinal_position
  from information_schema.columns
 where table_schema = 'supabase_migrations' and table_name = 'schema_migrations'
 order by ordinal_position;
-- expect three columns: version (text, not null), statements (text[]), name (text)

select version, name, coalesce(array_length(statements, 1), 0) as statements
  from supabase_migrations.schema_migrations
 order by version;
-- expect exactly 14 rows, 20261103000100 … 20261118000100, each with a name and statements > 0

select count(*) from supabase_migrations.schema_migrations where version !~ '^[0-9]{14}$';
-- expect 0
```

Expected: 3 tables with `rowsecurity=true`; 10 new policies; no anon grant; no UPDATE/DELETE for
`authenticated` on `vault_sync_operations`; all three FKs `ON DELETE CASCADE`. After migration 14:
zero rows with `anon = true`; exactly one row (`is_admin`) with `authenticated = true`; every row
with `service_role = true`; no `anon`/`authenticated` entry in the `postgres` function default ACL;
no `anon` entry in the table default ACL and no `INSERT/UPDATE/DELETE` for `authenticated`; every
sequence false for both roles. A `supabase_admin` row in the default-ACL result is expected and
cannot be changed by `postgres`; record it, do not claim it was fixed.

## End-to-end test plan

Use **synthetic records only**. Suggested identities:
`pbj.stage86.a+<run-id>@example.test` and `pbj.stage86.b+<run-id>@example.test`. Use disposable browser
profiles (one per account/device) so no production browser storage is opened. Record only IDs,
status codes, revisions, ciphertext hashes and pass/fail; never paste keys, plaintext entries or
tokens into reports.

| # | Scenario | Procedure | Expected evidence |
| --- | --- | --- | --- |
| 1 | Account A registration | Register A through the local app against the test project; complete email confirmation if the test project requires it. | 201/202 as configured; one auth user, one profile, one Free wallet, one subscription. |
| 2 | Account B registration | Repeat for B with a different address. | Same counts; B's IDs differ. |
| 3 | Independent encryption setup | A and B each enable sync; save both recovery keys offline. | Distinct recovery keys and DEKs; two wraps per account; no key material in server responses. |
| 4 | Encrypted record upload | A creates a synthetic task and journal entry, syncs, then reads A's rows directly as the service role. | Stored `ciphertext` is an AES-GCM envelope; no plaintext string appears in the row or server logs. |
| 5 | Cross-account rejection | As B, request A's `collection`/`record_id` through `/api/sync/pull`, `/api/sync/keyring` and direct PostgREST selects/updates/deletes. | B receives no A rows and all foreign writes are refused by RLS; A's revisions unchanged. |
| 6 | Second-device recovery | Open a clean browser profile for A, sign in, choose recovery, enter A's recovery key. | B's data is absent; A unlocks, pulls ciphertext and decrypts the synthetic records. |
| 7 | Cross-device synchronisation | Edit the task in profile A1, sync; sync A2. | A2 shows the new value and revision; no duplicate record. |
| 8 | Offline changes | Block the network in A1, create/edit a record, restore the network, sync. | Record is queued while offline and accepted once; exactly one revision increase. |
| 9 | Simultaneous edits | Change the same record in A1 and A2 without syncing between edits, then sync both. | The second writer receives a conflict; both values are preserved locally/remotely. |
| 10 | Conflict resolution | Choose “keep this device” once and “use synced version” once on separate records. | Local choice uploads against the remote revision; remote choice discards only the local pending edit; no silent overwrite. |
| 11 | Key rotation | Record the current key version; rotate using A's recovery key. Interrupt the browser after at least one record conversion, reopen, unlock and resume. | New version published; converted and old-version records remain readable; resume converts the rest; no duplicate revision for already-converted records; old wraps remain. |
| 12 | Stale device | Keep A2 offline with an old snapshot; edit the same record in A1 and sync; bring A2 back. | A2 cannot overwrite the newer revision; conflict/tombstone behaviour preserves the newer value. |
| 13 | Account export | Request `/api/auth/export` as A; inspect the file. | Own profile/wallet/subscription/records only; vault entries are ciphertext; no service key, anon key, password, JWT or plaintext synthetic phrase. |
| 14 | Device revocation | Enrol A1 and A2, sync both, then revoke A2 from A1 (Settings → Encrypted sync → Devices → Revoke, or `POST /api/sync/devices/<id>/revoke`). Keep a queued edit on A2 first. Then retry A2's pull, push, keyring read, keyring publish and a reload. | A2's pull, push and keyring calls return 403 `device_revoked`; its queued edit is retained, not discarded, and the error names the revocation; A2's cached ciphertext and in-memory DEK still decrypt what it already had (documented limitation); A1 keeps syncing, can rotate, and still decrypts every record. The device row remains with `revoked_at` set. |
| 15 | Account deletion | Delete A through the app with typed confirmation; inspect the test database and the browser cache. | Auth user/profile/wallet/subscription and all A sync rows (records, wraps, devices, operations) are gone; B untouched; local encrypted sync cache cleared on A's device; subsequent A requests 401. |

Scenario 15 was executed 19 Nov 2026 and passed: typed confirmation, cancel and wrong-case are inert;
a one-shot transport failure left the account, session and local vault intact and the retry succeeded;
the success notice appeared only after the server confirmed; the local vault, account entry, session
key and IndexedDB cache were cleared; and the database held zero rows for A in every user-owned table
(including revoked devices, the sync ledger and the user-keyed spend counters) while B kept its own
rows. The deleted account's second device was refused on `/api/auth/me`, pull and re-enrol (401) and
could not sign in again, but kept its already-downloaded ciphertext and two queued edits as documented.
Both fixtures were then deleted through the same route, leaving 0 auth users and 0 public rows. See
`docs/account-deletion.md` for the inventory, failure table and limits.

### Additional checks

- Run the catalog audit with `npm run stage86:rls`. `security:rls-catalog` loads `.env`, which holds
  production values, so it audits production instead of the disposable project.
- Run the schema audit with `npm run stage86:schema` (read-only; see below).
- Signed-out `/api/sync/pull`, `/push`, `/keyring` return 401.
- A foreign `Origin` mutation returns 403.
- Keyring POST with `user_id`/`userId` in the body is rejected.
- Push with a reused operation id for a different record is rejected.
- Wrong recovery key, wrong passphrase, tampered ciphertext and moved record fail closed.
- The server never logs recovery keys, passphrases, DEKs, plaintext records or session tokens.
- The test project has no real data and no production redirect URLs.

### Public-schema audit (19 Nov 2026)

The RLS audit covers tables, policies, grants and function privileges. It does not compare columns,
keys, foreign keys, indexes or function bodies, so a hosted database could differ structurally from
the repository while every earlier check passed. `npm run schema:catalog` closes that gap:

1. replay all 15 migrations into a fresh embedded PostgreSQL schema (the bootstrap supplies only the
   `auth.users` identity table, `auth.uid()` and the three API roles);
2. snapshot both catalogs with the same queries;
3. compare tables, columns and types/nullability, primary, unique and check constraints, foreign keys
   with their delete/update rules, indexes, triggers, function signatures and bodies, and sequences.

The Stage 8.6 wrapper is `npm run stage86:schema`; it loads the disposable target, requires the exact
`STAGE86_CONFIRM_TARGET`, refuses production and opens `BEGIN READ ONLY`. `.env` is not loaded when a
Stage 8.6 target is active, so the audit cannot fall back to production credentials.

```
STAGE86_CONFIRM_TARGET="https://bzexlprowonjnlofbetm.supabase.co" npm run stage86:schema
```

Result on `PBJ-Stage86-Test` (PostgreSQL 17.12, read-only): every area matched, with no differences.

| Area | Replay | Hosted | Result |
| --- | --- | --- | --- |
| Public tables | 23 | 23 | PASS |
| Columns, types and nullability | 227 | 227 | PASS |
| Primary, unique and check constraints | 154 | 154 | PASS |
| Foreign keys and delete rules | 28 | 28 | PASS |
| Indexes | 59 | 59 | PASS |
| Triggers | 10 | 10 | PASS |
| Functions and signatures | 34 | 34 | PASS |
| Sequences | 0 | 0 | PASS |

Function bodies are compared by a hash of the normalised `prosrc`, so a hosted function that drifted
from the repository fails even when its signature matches. The comparison code is tested offline by
`npm run schema:catalog:test` 19/19, which asserts the replay inventory (23 tables, cascade and
set-null foreign keys, composite primary keys, named unique constraints, the partial active-device
index, the append-only trigger) and proves the differ reports a dropped column, a missing or
unexpected table, a changed delete rule and a changed function body.

**Scope:** this ran against the disposable project, which is the only hosted database with the full
15-migration chain. The production-connected project still has no read-only URL (8.3.7) and runs an
earlier migration set. No hosted setting, object or row was changed; the audit only reads.

## Safety checklist before execution

- [ ] A separate disposable Supabase project exists; the production project is not open in any tab.
- [ ] `.env.stage86-test` is mode 600, gitignored, and contains only test-project values.
- [ ] `npm run stage86:check` prints the expected test URL/ref and passes.
- [ ] The exact URL is repeated in `STAGE86_CONFIRM_TARGET` for the command.
- [ ] `npm run stage86:migrations:audit`, `stage86:migrations:test`, `stage86:hardening:test` and
      `stage86:runner:test` pass.
- [ ] `supabase/.temp/project-ref` does **not** point at production for the migration session, or
      every CLI command passes `--remote="$SUPABASE_DB_URL"` explicitly.
- [ ] `npm run stage86:migrate:plan` shows 14 pending versions, 0 history rows and 0 public tables.
- [ ] The project is empty; no real user or journal data is present.
- [ ] Email confirmation/SMTP for the disposable project is understood; no production auth setting is
      changed.
- [ ] A rollback/export exists before applying or deleting anything.
- [ ] The owner has approved applying the migration and the test plan.

## Registration and platform-ACL findings (19 Nov 2026)

Two items had been carried as unresolved blockers. Both were re-investigated read-only; neither is a
Stage 8.6 acceptance criterion, and one was partly an application defect.

### Normal registration

The public auth settings endpoint (read-only, 200) reports `mailer_autoconfirm=false`,
`disable_signup=false` and the `email` provider enabled. The app's `/api/auth/register` was called once
with a fresh synthetic address and returned `401 link_invalid_or_expired`. A single raw GoTrue signup
with the same body showed the true provider answer:

```
HTTP 400  {"code":400,"error_code":"email_address_invalid",
           "msg":"Email address \"…@example.test\" is invalid"}
```

GoTrue rejects the reserved `.test` TLD before creating a user, and the app's generic error mapper
folded any message containing "invalid" (or any 401) into the expired-link wording. That mapping is a
real application defect: it told a user with an unusable address to request a new link. It is fixed
in `server/supabaseAuth.ts` (`email_address_invalid` → `400 email_invalid`, and link wording is now
limited to token/OTP/410 failures) and covered by `npm run auth:supabase:test` 123/123. A live re-check
could not confirm the new wording because the provider was already returning 429.

A second raw signup with `@example.com` (accepted by the validator) returned:

```
HTTP 429  {"code":429,"error_code":"over_email_send_rate_limit","msg":"email rate limit exceeded"}
```

So the disposable project has a mailer, but its default email quota is exhausted. The app maps that
correctly to `429 rate_limited` (verified live and in tests). Completing a normal signup → verification
→ sign-in journey needs an owner action: configure custom SMTP (3.4) and use a mailbox that can be
read, or wait for the hourly quota and use a deliverable address. No hosted setting was changed, and
no further provider emails were requested. Registration is an authentication-journey requirement
(3.6, 8.7), not part of the 8.6 scenario list.

### Platform default ACL

Read-only catalog inspection of the disposable database (PostgreSQL 17.12, `BEGIN READ ONLY`):

| Fact | Evidence |
| --- | --- |
| Public schema owner | `pg_database_owner` |
| Public objects | 23 tables, 59 indexes, 34 functions — **all owned by `postgres`**; zero owned by `supabase_admin` |
| `postgres` default ACL | functions EXECUTE: `postgres`, `service_role`; tables: `authenticated=r` only, no anon, no authenticated writes; sequences: no anon/authenticated |
| `supabase_admin` default ACL | functions EXECUTE and table `arwdDxtm` and sequence `rwU` to `postgres`, `anon`, `authenticated`, `service_role` — **applies only to objects that role creates** |
| Effective API exposure | no anon-executable public function; authenticated executes exactly `is_admin()`; no anon table privileges |
| Can the migration role change it | no: `pg_has_role('postgres','supabase_admin','member')` is false |

Because no public object is owned by `supabase_admin`, the default ACL currently applies to nothing
reachable through PostgREST. It is a latent, platform-managed limitation, not an active exposure. The
enforceable control is ownership: the RLS audit now fails if any public table, sequence or function is
owned by a role other than `postgres` (“No public object is owned by a platform role”, PASS on the
disposable project), so a future platform-created object is detected instead of silently inheriting
the grant. The remaining BLOCKED row is informational. Changing the platform default would require
Supabase support or a dashboard-managed platform role; it is not attempted here.

## Remaining blockers and limits

- The disposable project exists and has been exercised; `.env.stage86-test` is filled only on the
  owner's machine and is gitignored. A fresh worktree has no credentials by design.
- All 15 scenarios have been executed (18–19 Nov 2026), including two-account isolation, multi-device
  sync, export and deletion. The items below are limits of the environment, not unexecuted tests.
- `npm run stage86:migrate:plan` and `--apply` have been rehearsed only against a throwaway local
  cluster (`stage86:runner:test`); their hosted path (TLS session pooler, Supabase roles, `auth.uid()`)
  is unexercised until the plan step is run after approval.
- `psql` is not installed on this machine, so every previous `psql -f` instruction in the older
  deployment docs is historical; the runner is the supported executor here.
- `supabase/.temp/project-ref` is the production ref, and `supabase/.temp/pooler-url` names the
  production pooler. Any CLI command without an explicit `--remote="$SUPABASE_DB_URL"` targets
  production. Run `npx supabase unlink` before the session or keep the explicit URL in every command.
- The optional encryption passphrase has no “add passphrase” UI, so the test plan can use the
  recovery-key route only unless that UI is added.
- Device revocation is server-enforced per device id: pull, push and re-enrolment are refused after
  revocation, but it cannot erase data or keys a device already downloaded, and it does not sign
  that device out of the account. A revoked device that still holds the recovery key or an
  unwrapped data key can enrol again under a **new** device id; only rotating the recovery key would
  cut that off, and recovery-key replacement is not implemented.
- Recovery-key replacement is not implemented.
- The app has no automated browser harness in this repository, so scenarios 1–15 are manual; the
  local crypto/engine/migration/target suites are automated and run without a database.
- `vault_records.ciphertext` remains a text column containing JSON; the migration does not change it.
