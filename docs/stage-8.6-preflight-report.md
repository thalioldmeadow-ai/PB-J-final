# Stage 8.6 Phase 2 preflight report

**Date:** 17 November 2026  
**Target:** separate disposable Supabase project `PBJ-Stage86-Test`  
**Status:** Phase 2 preflight passed; Phase 3 read-only identity check completed; **migration blocked before write**; nothing applied.

## Target

- **Project ref:** `bzexlprowonjlofbetm`
- **Target URL:** `https://bzexlprowonjlofbetm.supabase.co`
- **Local app origin:** `http://127.0.0.1:3200`
- **Test data directory:** `.stage86/data`
- **Environment file:** `.env.stage86-test` (mode `600`, gitignored)

No keys or passwords are included in this report.

## What was run

| Check | Result |
| --- | --- |
| `npm run stage86:check` | **Pass** after correcting the template ref/URL mismatch. |
| `npm run stage86:check -- --db` | **Pass**: database URL present; direct host and test ref validated offline. |
| `npm run stage86:migrations:audit` | **57/57 pass**; no connection. |
| `npm run stage86:target:test` | **8/8 pass**. |
| `npm run stage86:serve` with exact confirmation | **Pass**; app started on port 3200. |
| `GET /api/health` | `status=ok`, `authConfigured=true`, `supabaseReachable=true`, `storageWritable=true`, `dataDirConfigured=true`. |
| `GET /api/auth/config` | `provider=supabase`, `emailVerification=true`, `sessionDays=30`. |
| Runtime `.env` access audit | **No root `.env` read recorded** during startup. |
| Data directory | `.stage86/data` created; root `data/` was not used. |
| Service-role key against the test project | Supabase Auth admin endpoint returned `200`; key is accepted by the selected test URL. |
| Production indicators | Known production ref absent from all non-marker test values, served browser config and runtime logs. |
| Secret leakage scan | No anon key, service-role key or database URL/password found in the captured terminal logs. |

## Findings and local corrections

1. The first `stage86:check` correctly refused the target because
   `STAGE86_TEST_PROJECT_REF` and `STAGE86_TEST_PROJECT_URL` were still template placeholders while
   `SUPABASE_URL` already pointed at the new test project.
2. The non-secret ref/URL fields, Vite URL/anon setting, JWKS URL and JWT issuer were updated locally to
   the test project. Credential lines were preserved and never printed.
3. The loader and app started with the intended test configuration. The root `.env` was not read by the
   Stage 8.6 process; `server/env.ts` has an explicit `STAGE86_TEST_PROJECT=true` guard and Vite uses
   `.stage86` as its env directory.
4. No test account, migration, row, schema change or production operation was performed. The
   service-role check was a read-only Auth admin request.

## Database connection validation

The database password was supplied locally. A duplicate empty `SUPABASE_DB_PASSWORD` line was removed
and `SUPABASE_DB_URL` was set to the direct test-project host, without printing either value. The
offline checker reports:

```text
database URL: present
database password: present
PASS: Stage 8.6 target configuration is isolated and complete.
No network request was made and no migration was applied.
```

Validated shape (no credentials shown): `postgresql://postgres@db.bzexlprowonjlofbetm.supabase.co:5432/postgres`.
The host is the direct test-project host, not the production host. The checker did **not** connect to
the database, so actual network reachability and credentials have not been tested.

## Phase 3 attempt — blocked before apply (17 November 2026)

A read-only connection was made through the project-scoped session pooler
`aws-1-ap-northeast-1.pooler.supabase.com` for ref `bzexlprowonjnlofbetm`. No SQL write was issued.

Measured pre-state:

| Item | Value |
| --- | --- |
| Database / user | `postgres` / `postgres` |
| PostgreSQL version | `17.12` |
| `auth.users` and `auth.uid()` | present |
| Roles | `anon`, `authenticated`, `service_role`, `postgres` present |
| Public tables | **0** |
| `supabase_migrations.schema_migrations` | **absent** |
| Public `profiles` / `vault_records` | **absent** |
| Sync tables | all absent; migration 13 not applied |
| Auth users | 0 |

**Stop condition:** the project does not contain the first 12 migrations or their baseline tables. More
importantly, the default ACL for tables created by `postgres` in `public` grants both `anon` and
`authenticated` `arwdDxtm` (all table privileges, including `TRUNCATE`, `REFERENCES`, `TRIGGER` and
`MAINTAIN`). Migration 13 revokes `anon` and grants authenticated the intended row privileges, but it
does not revoke the authenticated `TRUNCATE`/`REFERENCES`/`TRIGGER`/`MAINTAIN` extras; the missing
privilege-hardening migrations do that. Applying migration 13 alone would therefore fail the required
authenticated-permission verification and leave an app schema without `profiles` or `vault_records`.

No SQL was executed, no tables were created, no migration version was recorded, and no hosted setting
or data was changed. Resolve this by authorizing the prerequisite baseline migrations (or restoring a
verified baseline snapshot) on the disposable project, then rerun Phase 3 with only the intended
migration(s).

## Stop gate

No migration is applied. Do not run `supabase db push`, `psql`, or any schema command until the owner
approves the disposable project sequence. The exact target URL confirmation is still required per
command.
