# Supabase database, authentication and security

Phase 1 adds the database schema, RLS, transactional functions and seed data.
Phase 3 adds append-only administrator auditing and server-side admin authorisation.
Phase 4 connects registration/login/password reset to Supabase Auth and keeps the
encrypted journal local.
Phase 5 adds the credit-ledger invariants, uncertain-outcome reconciliation, audited
administrator adjustments, spend-rejection tracking and a guarded legacy-wallet importer.
Phase 6 adds the Supabase admin overview, usage analytics and audited credit management
(settings, wallet search, user ledger and add/remove adjustments).

## Migrations

Apply in filename order:

1. `migrations/20261103000100_schema.sql`
2. `migrations/20261103000200_seed.sql`
3. `migrations/20261103000300_functions.sql`
4. `migrations/20261103000400_rls.sql`
5. `migrations/20261104000100_phase3_admin_security.sql`
6. `migrations/20261104000200_phase5_credits.sql`
7. `migrations/20261104000300_phase6_admin_overview.sql`
8. `migrations/20261104000400_phase6_usage_analytics.sql`
9. `migrations/20261104000500_phase6_credit_management.sql`
10. `migrations/20261110000100_revoke_unnecessary_privileges.sql` — **applied 10 Nov 2026**
11. `migrations/20261110000200_audit_log_account_deletion.sql` — **applied 10 Nov 2026**
12. `migrations/20261110000300_revoke_maintain.sql` — **applied 14 Nov 2026**
13. `migrations/20261117000100_personal_data_sync.sql` — **prepared, not applied**
14. `migrations/20261118000100_harden_privilege_defaults.sql` — **prepared, not applied**
15. `migrations/20261119000100_device_revocation.sql`
16. `migrations/20261214000100_account_recovery.sql` — **prepared, not applied**. Adds the
    server-only `auth_recovery_codes` and `auth_apple_tokens` tables and the service-role
    functions `replace_recovery_codes` and `consume_recovery_code`. Rollback:
    `rollback/20261214000100_account_recovery.down.sql`. Apply to the disposable project
    first, then production, only with the owner's approval.

With the Supabase CLI linked to a project (the CLI may prompt for the database password):

```bash
npx supabase link --project-ref PROJECT_REF
npx supabase db push --remote
```

Stage 8.6 uses a **separate disposable project**, never the production-linked project. Prepare it
with `.env.stage86-test` and read `docs/stage-8.6-test-environment.md` before applying anything:

```bash
cp .env.stage86-test.example .env.stage86-test
chmod 600 .env.stage86-test
npm run stage86:check                 # offline target validation
npm run stage86:migrations:audit      # static migration review
npm run stage86:migrations:test       # embedded PostgreSQL replay
```

Migration 13 is prepared but not applied to any hosted project. Do not use `supabase db push` until the
owner has approved the disposable target and the exact URL confirmation has been displayed.

### Applying the chain with the Stage 8.6 runner

`psql` is not installed here, and `supabase db push` applies several files in one audited-hard-to-read
run. The reviewed executor is `scripts/stage86/apply-migrations.ts`:

```bash
STAGE86_CONFIRM_TARGET="https://<test-ref>.supabase.co" npm run stage86:migrate:plan
STAGE86_CONFIRM_TARGET="https://<test-ref>.supabase.co" npm run stage86:migrate:apply
```

It validates the disposable target through `scripts/stage86/target.ts`, checks the connected identity
before every file, applies one file per transaction with stop-on-error, verifies each group, and skips
versions already in `supabase_migrations.schema_migrations`, so a rerun resumes. History rows are
written only through the CLI:

```bash
npx supabase migration repair --status applied <version...> --remote="$SUPABASE_DB_URL" --yes
```

That command writes history only and creates the CLI's own table
(`version text primary key`, `statements text[]`, `name text`). Never insert history rows by hand.
Always pass `--remote="$SUPABASE_DB_URL"`: this checkout's `supabase/.temp/project-ref` is the
production ref, so a bare `--remote` targets production. Procedural details and verification queries:
`docs/stage-8.6-test-environment.md`.

## Security verification

Hosted RLS, two-account isolation, administrator access and the admin mutation path each have a
repeatable check:

```bash
npm run security:rls-catalog                 # pg_class, pg_policies and grants, read-only
npm run accounts:rls                         # two real accounts, 39 checks
npx tsx scripts/verify-admin-access.ts       # positive admin access
npx tsx scripts/verify-admin-mutations.ts    # admin mutation on disposable accounts
```

Results, limits and the break-glass retirement plan: `docs/security-verification.md`.

Migration 10 revokes TRUNCATE/REFERENCES/TRIGGER from `authenticated` and `anon` and removes
them from the default privileges for future tables. It has a matching down file at
`rollback/20261110000100_revoke_unnecessary_privileges.down.sql`. **Applied 10 November 2026**
with `psql --single-transaction -v ON_ERROR_STOP=1 -f`; `security:rls-catalog` now reports the
TRUNCATE check as PASS.

Migration 11 fixes the account-deletion blocker: the append-only rule now permits a one-way
redaction of the four account-reference columns, and a `BEFORE DELETE` trigger on `profiles`
performs it (plus writes an `account.deleted` system row) for every deletion path. History,
evidence columns and mutation denial are preserved. **Applied 10 November 2026**; hosted
account deletion was verified with a disposable account. The execution record is in
`docs/migration-10-deployment.md`, and the design is in `docs/account-deletion.md`.

Migration 12 revokes PostgreSQL 17's `MAINTAIN` privilege from `authenticated` and `anon` on
public tables and from the `postgres` default ACL. It is prepared with a rollback at
`rollback/20261110000300_revoke_maintain.down.sql`; it was **applied to hosted on 14 Nov 2026**
(`MAINTAIN` 18 → 0 tables for `authenticated`, 0 for `anon`, removed from the `postgres` default
ACL). `postgres` cannot
alter `supabase_admin`'s default ACL (not a member), so that platform grant is documented rather
than changed. Findings: `docs/security-verification.md`.

## Rollback

Every reversible migration gets a matching down file in `supabase/rollback/`, named after the
migration. The newest migration has a rehearsed rollback:

```bash
bash scripts/rehearse-migration-rollback.sh   # proves it on a disposable cluster
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
  -f supabase/rollback/20261104000500_phase6_credit_management.down.sql
```

Do not invent a rollback for a migration that created tables with live data; restore the
verified dump instead. Full procedure, verification queries, rehearsal results and limits:
`docs/migration-rollback.md`.

For a disposable local/CI database:

```bash
npx supabase db reset
```

Do not run these against production until the existing JSON backup has been verified and
the rollout has been approved.

## Auth environment

Server-only:

```bash
SUPABASE_URL="https://PROJECT_REF.supabase.co"
SUPABASE_ANON_KEY="..."
SUPABASE_SERVICE_ROLE_KEY="..."
APP_ORIGIN="https://your-app.example"
SUPABASE_AUTH_ENABLED="false"  # set true only when switching live auth
```

The service-role key bypasses RLS and must never appear in `VITE_` variables or the browser.
The browser calls only this app's `/api/auth/*` routes; it does not receive Supabase tokens.
`SUPABASE_AUTH_ENABLED=false` keeps the legacy account path while the connection is
verified; set it to `true` only for the controlled auth cut-over.

## Staged connection check

With the three server credentials present, verify the hosted project without changing
live auth or data:

```bash
npm run supabase:connection
```

The probe uses `@supabase/supabase-js` on the server, prints only variable names, the
project ref and schema readiness, and exits non-zero until the migration tables and Free
plan seed are present. It does not print a key or row data. `SUPABASE_AUTH_ENABLED=false`
keeps registration/login on the legacy path during this stage.

## Required Auth dashboard configuration

1. Authentication → URL Configuration: set the Site URL and add
   `<APP_ORIGIN>/api/auth/callback` to the redirect allow list. Add localhost/preview
   callbacks for those environments.
2. Keep email confirmation enabled.
3. Configure custom SMTP for production. The default sender is testing-only and rate-limited.
4. Replace the Confirm signup email link with:

   ```html
   <a href="{{ .RedirectTo }}?token_hash={{ .TokenHash }}&type=signup">Verify my email</a>
   ```

5. Replace the Reset password email link with:

   ```html
   <a href="{{ .RedirectTo }}?token_hash={{ .TokenHash }}&type=recovery">Reset my password</a>
   ```

The callback exchanges the token hash server-side; it does not rely on the default
`{{ .ConfirmationURL }}` fragment session. See `docs/authentication.md` for the full flow.

## What registration creates

The `on_auth_user_created` trigger calls `create_profile_and_wallet`, which is idempotent.
Every new user gets one profile, one Free wallet using the 100-credit seeded allocation and
one Free/SANDBOX subscription with no RevenueCat purchase reference. The server calls the
same RPC after registration, login and verification as a safety net. The browser cannot
choose a plan, balance, period or administrator role.

## Local tests

The foundation and RLS suites use embedded PostgreSQL/PGlite and bootstrap a minimal
Supabase `auth` schema. The Supabase HTTP adapter suite mocks Supabase Auth/PostgREST at the
HTTP boundary. No hosted project is contacted.

```bash
npm run supabase:test
npm run security:test
npm run auth:supabase:test
```

`security:test` runs the admin middleware suite and the RLS/database-permission suite.
The two-connection concurrency test needs a real Postgres/Supabase database:

```bash
npm run supabase:concurrency:local
# or
SUPABASE_TEST_DB_URL="postgresql://..." npm run supabase:concurrency:test
```

The test creates and removes its own `auth.users` row. Use a disposable database, never
production, and never commit the URL.

## Security rules

- Authenticated users can read their own profile, wallet, credit history, usage,
  subscription and encrypted vault rows.
- Financial and billing writes happen only through `SECURITY DEFINER` functions called by
  the server's service-role client.
- `vault_records.ciphertext` is the existing encrypted payload. The server never sees
  plaintext journal content.
- `admin_users`, `admin_audit_log`, `ai_settings`, billing aliases, RevenueCat events,
  spend counters/reservations and safety tables have no ordinary-user policies.
- `admin_audit_log` is append-only and written through `record_admin_audit`, executable
  only by `service_role`.

## Administrator setup

After creating an administrator in Supabase Auth, add exactly that user id:

```sql
insert into public.admin_users (user_id)
values ('00000000-0000-0000-0000-000000000000')
on conflict (user_id) do nothing;
```

Do this with the service role or Supabase SQL editor, never from the browser.
Administrator access requires only the `admin_users` row: the shared `AI_ADMIN_TOKEN` break-glass
credential was retired on 14 November 2026 and is no longer read by the server.

## Data protection

The original JSON files remain untouched under `data/`. Phase 1 made a checksummed backup
under `backups/` (gitignored). The encrypted journal stays in the browser. Phase 4 creates
Supabase profiles, wallets and Free subscriptions for Supabase identities; it does not
import or reassign legacy browser wallets automatically.

## Phase 5 credit migration and rollback

Phase 5 is additive. Applying the migration does **not** import, grant, reset or delete a
legacy balance, and the running app continues to use `data/ai-credits.json` until an
explicit cut-over is implemented and approved.

What the Phase 5 migration adds:

- `credit_transactions.balance_before`, enforced by a trigger so every new row reconciles
  `balance_before + credits_delta = balance_after`;
- `uncertain` credit-request and spend-reservation states, plus explicit administrator
  reconciliation functions. An unclear provider outcome is never auto-refunded;
- `legacy_credit_imports`, `import_legacy_wallet(...)`, and an idempotent per-source import;
- `admin_adjust_credits(...)`, which requires a reason and writes one append-only audit row;
- `ai_spend_rejections` and `admin_financial_overview()` for the dashboard aggregates.

### Safe legacy import

Do not run this until the hosted schema is applied and a verified
`profiles.legacy_user_id` mapping exists.

```bash
npm run supabase:connection
npm run supabase:migrate-credits              # dry run
npm run supabase:migrate-credits -- --apply   # writes the JSON backup first
```

The importer reads `data/ai-credits.json` by default and never deletes or edits it. It
accepts ownership only from `public.profiles.legacy_user_id`; it never uses a token hash,
device id, email or browser-supplied id. A wallet with legacy requests/history is refused
for manual review, and a wallet that already has credit activity is never overwritten.

A redacted report is written to `reports/phase5-credit-migration-<timestamp>.json`. It
excludes token hashes. Unmatched wallets remain in the JSON file. The known wallet
`7d84bc015a65bb83c6ce25040cf6b1e969d5d619` (100 credits) is currently unmatched; do not
assign it to a person without verified ownership.

### Cut-over rule

Do not run two independently writable credit systems. The intended cut-over is:

1. apply and verify the nine migrations on staging;
2. import eligible wallets and compare balances/transaction totals to the backup;
3. switch the server credit and spend path to Supabase behind a reviewed deployment;
4. keep the JSON files read-only as a temporary backup;
5. roll back by restoring the JSON deployment and leaving Supabase data untouched.

The backend cut-over is not part of this migration. Until it is explicitly implemented,
tested against staging and approved, Supabase credit tables are a prepared destination,
not the live source of truth.

### Phase 5 tests

```bash
npm run supabase:phase5:test
npm run credits:migration:test
```

### Phase 6 tests

```bash
npm run ai:admin:supabase:test
npm run ai:admin:analytics:test
npm run ai:admin:credit:test
```

The credit-management suite exercises the real migration chain in PGlite, including
add/remove balances, before/after records, duplicate-request idempotency, negative-balance
rejection, administrator audit rows, break-glass handling, ordinary-user denial, settings
changes that leave existing wallets and historical transactions untouched, and the HTTP
admin routes.

These use embedded PostgreSQL and pure planners. They do not contact a hosted project and
do not touch the live JSON ledger.
