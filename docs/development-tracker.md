# Plan Believe Journal — Development Tracker

**Audit date:** 5 November 2026  
**Scope:** Stages 1–6 of the roadmap  
**Current gate:** Gate A complete and verified 5 November 2026. Security verification on 10 November 2026 (hosted RLS catalog, two-account isolation, administrator access and admin mutation) is recorded in `docs/security-verification.md`. Stage 2 remains partial: identity and ownership are proven for real hosted accounts, but the legacy JSON planes are still unreconciled.

This tracker is the persistent source of truth for implementation status. It is deliberately stricter than a code inventory: **“Complete” means implemented, connected, activated and observed working.** Code that exists but is disabled, unconfigured, unreachable or only covered by a mock is marked **partial** or **incomplete**, not complete.

## Status key

| Status | Meaning |
|---|---|
| **Complete** | Implemented, wired into the running app, and verified by a runtime check or a passing behavioural test. |
| **partial** | Some implementation and evidence exist, but a required connection, activation step, UI path, environment or test is missing. |
| **incomplete** | The required behaviour is missing, stubbed, unreachable or not connected. |
| **blocked** | Cannot proceed without a decision, credential, external setup, account or prerequisite. |

Priorities are **Critical**, **High**, **Medium** and **Low**. Dependencies refer to task IDs in this document.

---

## 1. Current release position

- **Stage 1 is complete as an audit deliverable:** every major surface has been inspected and this tracker has been created. Documentation reconciliation and version-control hygiene remain open as tracked debt.
- **The real delivery gate is Stage 2.** Hosted Supabase is reachable and the schema exists, but the app is still running on the legacy JSON account and credit planes. The Supabase auth, credit and analytics paths are built ahead of activation.
- **Later-stage code is ahead of rollout.** Stages 3–6 contain substantial implementation, but several acceptance paths cannot be exercised until identity, wallet ownership and admin access are reconciled.
- **No source code was changed during this audit.** The existing RevenueCat sandbox integration was preserved.

### Runtime snapshot

| Check | Observed result |
|---|---|
| Hosted Supabase | `SUPABASE_CONNECTION_OK`; 20 expected tables present; 9 migrations applied on hosted, 10 in the repository (migration 10 is prepared and **not applied**). |
| Hosted data | 7 profiles, 7 wallets, 7 subscriptions (5 audit fixtures plus the two human test accounts), 0 admin users, and append-only audit rows from the verification runs; vault and RevenueCat linkage rows are empty. |
| Local legacy data | 1 account in `data/auth.json`; 2 wallets in `data/ai-credits.json`, each with an allocated balance of 100; 0 AI requests recorded. |
| Auth runtime | `/api/auth/config` returns `provider: "supabase"`, `sessionDays: 30`, `emailVerification: false`. Supabase Auth is active for real hosted accounts; email confirmation is still disabled. |
| RevenueCat runtime | Sandbox; `purchasesEnabled: true`, `verificationConfigured: false`, `webhookConfigured: false`; products `monthly`, `yearly`, `lifetime`. |
| AI runtime | `enabled: false`; no active provider. OpenAI is configured but `OPENAI_ENABLED=false`. No Gemini integration. |
| Admin runtime | `/admin/ai` UI and API exist. A permanent administrator (`thalioldmeadow@gmail.com`) was provisioned on 14 Nov 2026 through `npm run admin:provision -- --apply`; `admin_users` contains exactly that row, and the second real account (`thalioldmeadow@outlook.com`) stays ordinary for security testing. Hosted probe: 19/19 admin routes PASS, anonymous 401, ordinary 403. The shared `AI_ADMIN_TOKEN` break-glass credential was retired on 14 Nov 2026 (server path, UI and `sessionStorage` removed); the old token now returns 401. The dashboard signs in with the administrator's own Supabase account (`src/lib/adminSupabase.ts`) and sends that session to the API, which still verifies it and checks `admin_users`. The dashboard sits outside the journal onboarding gate at `/#/admin/ai` (the app uses `HashRouter`), so anonymous visitors reach its sign-in screen and receive 401 from the API. Local suites: monitoring 22/22, supabase 19/19, credit 43/43, audit 100/100, admin 83/83, security 58/58. Interactive browser sign-in and post-sign-in dashboard checks remain to be performed by the account holder. |
| Version control | Git initialised; local `main` at `ed50ec4` (initial commit `316c640` plus `.gitignore` commit `ed50ec4`); `origin/main` remains at `316c640` until the approved commit is pushed. |
| Gate A backup | Application/local source, Git history and encrypted private data are verified at `/Users/188961/Downloads/PBJ-Gate-A-Backups/20261105T052703Z`; restore rehearsal passed lint and production build. The hosted Supabase backup (`pg_dump` schema/data/roles and a 23-table JSON export) is encrypted and verified; the restore was replayed into a disposable local cluster (20/20 tables, 25/25 foreign keys, 12/12 rows, 0 orphan rows). See `docs/backup-restore.md` and `docs/database-backup-restore.md`. |

### Verification baseline

| Check | Result |
|---|---|
| `npm run lint` — TypeScript | **Pass** |
| `npm run build` — Vite and server bundle | **Pass**, with a 2.2 MB client chunk, CSS optimizer warnings and `import.meta` CommonJS warnings. |
| Gate A backup/restore | **Pass** — clean restore at `/Users/188961/Downloads/PBJ-Gate-A-Restore/20261105T052703Z`; 8/8 private hashes match; `npm ci`, `npm run lint` and `npm run build` passed. |
| Hosted Supabase export | **Backup complete** — `pg_dump` 18.6 schema/data/roles plus a 23-table row-level JSON export, both encrypted and verified by decrypt/readback; the restore was replayed into a disposable local PostgreSQL 18.6 cluster (20/20 tables, 25/25 FKs, 12/12 rows, 0 orphan rows). |
| `npm run supabase:connection` | **Pass** — `SUPABASE_CONNECTION_OK` |
| Test baseline | **16 pass, 1 skipped, 3 fail** across 20 test commands covering 21 files. |
| `credits:migration:test` | **Fail 7/8** — expects 1 live wallet, finds 2. |
| `ai:audit:test` | **Fail 0/1** — calls `/spending/settings` without the required `confirm: true` and reason; the endpoint returns `confirmation_required`. |
| `ai:admin:analytics:test` | **Fail 15/44** — date-bound fixtures plus history/pagination assertions fail; the suite ends with a `TypeError` reading `requestId`. |
| `supabase:concurrency:test` | **Skipped** — `SUPABASE_TEST_DB_URL` is unset, so the real two-connection race was not run. |

There is **no aggregate `npm test` script** and no CI test workflow. The baseline is therefore a set of individually invoked `tsx` suites, not a release gate; `security:test` runs two files under one command.

---

## 2. Stage summary

| Stage | Objective | Gate status | Exit condition |
|---|---|---|---|
| **1** | Audit the application and create a persistent tracker | **Complete** | All major frontend, backend, database, auth, AI, billing and admin surfaces inspected; runtime evidence recorded; tracker published. |
| **2** | Establish Supabase as the verified foundation | **partial** | One canonical identity and wallet per user; migrations reproducible; hosted RLS proven; backup and rollback exercised. |
| **3** | Activate secure authentication and authorization | **partial** | Supabase Auth enabled; registration, verification, login, refresh, logout, reset and account deletion verified end-to-end; admin access proven. |
| **4** | Operate one canonical credit and subscription ledger | **partial** | Supabase wallet is authoritative; atomic reserve, settle and refund proven under concurrency; JSON ledger retired or explicitly fallback-only. |
| **5** | Activate the AI provider and agent safely | **partial** | One provider enabled; live request succeeds; credits are charged once; tools, confirmations, memory and refusals verified against the live model. |
| **6** | Make `/admin/ai` the operational control surface | **partial** | Admin signs in; overview, analytics, monitoring, credits and spending agree with one source of truth; controls change real behaviour; tests pass. |

### Stage 1 — Audit and development tracker

| ID | Stage | Task | Status | Priority | Dependencies | Evidence / acceptance | Next action |
|---|---|---|---|---|---|---|---|
| 1.1 | 1 | Inventory all frontend routes, pages and shared components | Complete | High | — | Route table and page review completed; all principal routes and detail/assign flows inspected. | Keep this inventory current as routes change. |
| 1.2 | 1 | Inventory Express routes, services and middleware | Complete | High | 1.1 | `server.ts`, auth, AI, billing, security and admin routers reviewed. | Add new endpoints to this tracker when introduced. |
| 1.3 | 1 | Inventory Supabase configuration and migrations | Complete | High | — | 9 migrations reviewed; hosted schema checked; 20 expected tables found. | Record future migrations in the migration log. |
| 1.4 | 1 | Review auth, credits, AI/agent and admin architecture | Complete | Critical | 1.1–1.3 | Runtime flags, source paths, tests and data planes compared. | Use findings in Stages 2–6. |
| 1.5 | 1 | Probe live configuration and integration status | Complete | Critical | 1.3 | Supabase connection, auth config, RevenueCat config and AI status probed. | Re-run probes after each activation change. |
| 1.6 | 1 | Establish build and typecheck baseline | Complete | High | — | Typecheck passes; production build passes with warnings. | Track bundle and test-gate debt separately. |
| 1.7 | 1 | Establish test baseline | Complete | High | — | 20 commands covering 21 files executed; 16 pass, 3 fail, 1 skip. | Fix the three failures and run the skipped concurrency suite. |
| 1.8 | 1 | Publish persistent development tracker | Complete | Critical | 1.1–1.7 | This document. | Update status and evidence as remediation lands. |
| 1.9 | 1 | Reconcile documentation with the actual system | Complete | Medium | 1.8 | `docs/authentication.md` now points to all nine migrations; `README.md` and `docs/deployment.md` describe the required Node/Express host; the incompatible GitHub Pages workflow is removed. Verified with `grep`, `test ! -e .github/workflows/deploy.yml`, typecheck and build. | Keep deployment docs aligned with the chosen Node host. |
| 1.10 | 1 | Establish a version-control checkpoint | Complete | Critical | 1.8 | Git initialised; initial commit `316c640` contains 194 files; `.gitignore` commit `ed50ec4`; local `main` is one commit ahead of `origin/main`. | Push the approved commit, then keep the remote current. |

**Stage 1 note:** the audit deliverable is complete. Tasks 1.9 and 1.10 are resolved; Stage 1’s remediation-hygiene items are closed.

---

## 3. Stage 2 — Supabase foundation and data ownership

| ID | Stage | Task | Status | Priority | Dependencies | Evidence / acceptance | Next action |
|---|---|---|---|---|---|---|---|
| 2.1 | 2 | Apply the migration set to hosted Supabase | Complete | Critical | 1.3 | 9 local migrations applied; `SUPABASE_CONNECTION_OK`; 20 expected tables present. | Keep a migration ledger and never edit applied migrations. |
| 2.2 | 2 | Verify schema, keys, constraints and relationships | Complete | High | 2.1 | 19 Nov 2026: `npm run stage86:schema` (read-only `BEGIN READ ONLY`) compared the hosted catalog of `PBJ-Stage86-Test` against a clean replay of all 15 migrations in an embedded PostgreSQL schema. All 8 areas matched with 0 differences: 23 tables, 227 columns with types and nullability, 154 primary/unique/check constraints, 28 foreign keys with their delete/update rules, 59 indexes (including the partial `vault_devices_user_active_idx`), 10 triggers, 34 function signatures with body hashes and 0 sequences. Regression coverage `schema:catalog:test` 19/19 detects a dropped column, a missing or unexpected table, a changed delete rule and a changed function body. Scope: the production-connected project has no read-only URL (8.3.7) and runs an earlier migration set, so this audit ran on the disposable hosted project that carries the full chain. | Re-run `npm run schema:catalog` after any migration, and against production once a read-only URL is approved. |
| 2.3 | 2 | Prove migrations replay from an empty database | Complete | High | 2.1 | Two independent empty-database replays verify the same chain. Hosted, 18 Nov 2026: all 15 migrations applied in filename order to the fresh `PBJ-Stage86-Test` project through the guarded runner, history recorded by the CLI, 22/22 per-group verification, `Pending: 0`, `db push --dry-run` reporting the remote up to date (8.6.4). Local, 19 Nov 2026: `stage86:migrations:test` 31/31 replays the 15 files on a fresh embedded schema, `schema:catalog:test` 19/19 asserts the resulting structure, and `stage86:schema` then proved the hosted catalog is identical to that replay. | The replay stays a manual command rather than a release gate; the missing aggregate/CI gate is tracked as S12. |
| 2.4 | 2 | Prove hosted RLS isolation between two real users | Complete | Critical | 2.1, 3.5 | 10 Nov 2026: two hosted accounts (`thalioldmeadow@gmail.com`, `thalioldmeadow@outlook.com`) exercised with real user JWTs — 39 checks, 0 failed, 20/20 table probes. Cross-account reads returned 0 rows, every write/RPC denial returned `42501`, vault foreign insert produced a real RLS violation, and anon was denied on all 20 tables. Evidence: `docs/security-verification.md`; repeat with `npm run accounts:rls`. | Re-run after any schema, policy or grant change. |
| 2.5 | 2 | Map every legacy JSON data plane to a Supabase target | Complete | High | 1.4 | Duplicate planes documented: auth, wallets, usage, AI settings, subscriptions and audit. | Use the canonical-target table in section 9. |
| 2.6 | 2 | Reconcile legacy accounts with Supabase identities | blocked | Critical | 3.13 | One local account and one hosted profile exist, but the migration/cutover relationship is not proven; local auth remains active. | Decide whether to migrate, link or retire the legacy account, then record the mapping. |
| 2.7 | 2 | Consolidate the two local credit wallets into one canonical wallet per user | blocked | Critical | 2.6 | Two local wallets exist; the migration test expects one live wallet and fails 7/8. | Identify the test/duplicate wallet, reconcile ownership, then re-run the migration test. |
| 2.8 | 2 | Retire duplicate usage and AI-settings reads | partial | High | 2.6 | Some admin panels read Supabase while overview and fallbacks read JSON; usage JSON currently has zero requests and Supabase usage is empty. | Choose canonical stores, backfill, then make all panels read the same source. |
| 2.9 | 2 | Make app-domain data survive logout, refresh and a new device | partial | Critical | 2.6 | Encrypted journal and budgeting are browser-local; server-backed persistence is not active for the core journalling experience. | Decide local-only versus synced journal, then implement and test the chosen contract. |
| 2.10 | 2 | Preserve encrypted journal data during migration | partial | Critical | 2.9 | Corrected 19 Nov 2026: the `atob` defect was already fixed in Stage 8.5 — `VaultStorage.unlock` skips the `<prefix>.__adopted` marker instead of decrypting it (`src/lib/storage.ts`), and adoption merges legacy plaintext into encrypted records before writing the marker. The marker still shares the encrypted-record key namespace, and no behavioural test covers it: `src/lib/storage.ts` is browser-only, no suite unlocks a pre-adoption vault, and the Stage 8.6 Chromium run unlocked the new sync service rather than this vault. | Keep adoption metadata out of the record namespace and add a browser regression test that unlocks a vault written before adoption. |
| 2.11 | 2 | Migrate profile, settings, budget and transaction data | incomplete | High | 2.6 | Budgeting remains local-vault only; mood and theme settings live outside the encrypted vault; no hosted migration path is verified. | Define which data is private local-only and which is account-synced; migrate the latter. |
| 2.12 | 2 | Write and exercise a migration and rollback runbook | Complete | Critical | 2.1 | `docs/migration-rollback.md` documents the down-migration convention, the exact commands, verification queries and what breaks after a rollback. `supabase/rollback/20261104000500_phase6_credit_management.down.sql` reverses the newest migration (four admin credit RPCs, additive only). Rehearsed 5 Nov 2026 via `scripts/rehearse-migration-rollback.sh` on a disposable PostgreSQL 18.6 cluster: migrations 1–8 → fingerprint `86014a0d…`; add migration 9 → `6fe02824…` with 4 functions; down → back to `86014a0d…`, 0 functions, rows unchanged at 7; app build and HTTP 200 on `/`; down repeatable and the migration re-applies. Evidence: `rollback-rehearsal-local.txt`. Migrations 1–8 have no down file and require the dump-restore path. | Add a down file and rehearsal for any migration that creates data-bearing objects. |
| 2.13 | 2 | Verify database backup and restore | Complete | Critical | 2.1 | Backup taken and verified 5 Nov 2026 (pg_dump 18.6 against server 17.11; 23 tables / 14 rows JSON cross-check, 5-file dump set, decrypt readback intact). Restore **rehearsed** the same day into a disposable local PostgreSQL 18.6 cluster on 127.0.0.1:55432 created and destroyed for the test: 20/20 public tables, 33/33 functions, 9/9 triggers, 14/14 policies, RLS on 20/20, 25/25 foreign keys, 12/12 public rows, 1 auth user with a bcrypt hash, 1 identity, 0 orphan rows across all 25 FKs. Evidence: `restore-rehearsal-local.txt`. The dump carries no platform-level `anon`/`authenticated` grants, so re-apply default privileges after any restore. | Re-run the rehearsal after each new backup. |
| 2.13a | 2 | Verify application and local-data backup/restore | Complete | Critical | 1.10 | App source archive (199 files; the 194-file pre-documentation archive is retained as `app-source-tested.tar.gz`), complete Git bundle, and AES-encrypted private archive (`.env`, three JSON ledgers, browser-localStorage vault export, previous local backup) created at `/Users/188961/Downloads/PBJ-Gate-A-Backups/20261105T052703Z`. The partial hosted-Supabase export is stored beside them as `supabase-database.tar.gz.enc`. Separate restore at `/Users/188961/Downloads/PBJ-Gate-A-Restore/20261105T052703Z` passed `npm ci`, `npm run lint` and `npm run build`; 8/8 private hashes match. | See `docs/backup-restore.md`; re-run after material source/data changes. |
| 2.13b | 2 | Verify browser-vault backup decryption | Complete | Critical | 2.13a | Decrypt-verified on 5 Nov 2026 with the real vault password entered at a hidden prompt: 600,000 PBKDF2 iterations accepted, 2 collections (`serene_ai_conversations`, `serene_mood_entries`), 2 records, 0 duplicate ids, 0 malformed, 1 `__adopted` marker skipped, `VAULT_VERIFY_OK`, report PASS at `/Users/188961/Downloads/PBJ-Gate-A-Backups/20261105T052703Z/vault-verification-report.txt`. The export has no journal collection, so journal entries are not covered. | Re-run the verifier after any new vault export. |
| 2.14 | 2 | Define retention, export and account-deletion behaviour | Complete | High | 2.12, 3.13 | Retention, export and deletion behaviour are now defined and exercised: `GET /api/auth/export` (audited 19 Nov, complete across server rows, local collections, preferences and synced records), and `DELETE /api/auth/account` with a typed confirmation, server-derived ownership, post-deletion verification and explicit erasure of the user-keyed counters that carry no foreign key. Retained on purpose and documented: audit evidence with redacted references plus an identity-free tombstone, RevenueCat event history with a nulled account reference, the global settings row with a nulled editor, and copies on other devices, in exports and in backups. See `docs/account-deletion.md`. | Keep the inventory current when a table is added; a new user-owned table needs its own cascade or explicit delete step. |

**Stage 2 acceptance gap:** the database is connected, but “connected” is not the same as “single source of truth.” Auth, wallets, usage, settings and subscriptions still have parallel representations. 19 Nov 2026: the schema itself is no longer a gap — 2.2 and 2.3 are proven against a clean replay — so what remains in Section 2 is identity/wallet reconciliation (2.6–2.8) and the journal/budget data contract (2.9–2.11).

---

## 4. Stage 3 — Authentication, authorization and security

| ID | Stage | Task | Status | Priority | Dependencies | Evidence / acceptance | Next action |
|---|---|---|---|---|---|---|---|
| 3.1 | 3 | Registration, login and session issuance | Complete | Critical | 2.1 | Supabase auth routes, encrypted HttpOnly cookie, profile/wallet creation and mocked tests exist. | Verify against hosted auth before calling Stage 3 complete. |
| 3.2 | 3 | Refresh, logout and server-side revocation | Complete | Critical | 3.1 | Refresh and revocation code and tests exist; cookie is HttpOnly, SameSite=Strict and Secure in production. | Add a hosted copied-cookie rejection test. |
| 3.3 | 3 | Password reset | Complete | High | 3.1 | Server-mediated reset flow and tests exist. | Verify one real reset email and token exchange. |
| 3.4 | 3 | Email verification and callback | partial | Critical | 3.1 | Callback, resend, verified-state handling and throttling exist. 15 Nov 2026: `auth:supabase:test` 63/63 adds the callback `redirect_to` assertion and proves the resend limit (10 accepted, 11th `429`); invalid, replayed and already-verified links are covered. Hosted project reports `mailer_autoconfirm: true`, so **no verification email is sent and every new account is auto-confirmed**; a real delivered email has never been tested. | Requires owner configuration (see 3.17): enable Confirm email, set SMTP to Resend, install the token-hash templates, then run one real signup→verify journey. |
| 3.5 | 3 | Enable Supabase Auth as the live provider | Complete | Critical | 3.1–3.4 | 15 Nov 2026: `SUPABASE_AUTH_ENABLED=true` with all three server values; `/api/auth/config` reports `provider: "supabase"`; a registry-time registration through the app created a real hosted Supabase user (18/18 checks). | Done. |
| 3.6 | 3 | Prove end-to-end auth on the hosted path | partial | Critical | 3.5 | 15 Nov 2026: hosted registration, account initialisation, duplicate handling, app login/logout, password sign-in and deletion were exercised with one disposable account (`accounts:registration`, 22/22). Later the same day `accounts:lifecycle` verified export, deletion, audit retention and the session lifecycle hosted (40/40). **Position corrected 19 Nov 2026:** the project does have a mailer (`mailer_autoconfirm=false`, `disable_signup=false`, email provider enabled), and the route does not return 503. A raw signup with the reserved `.test` domain returns `400 email_address_invalid` — which the app previously mislabelled as `401 link_invalid_or_expired` (a real defect, now fixed and covered by `auth:supabase:test` 123/123) — and an accepted `@example.com` address returns `429 over_email_send_rate_limit`. Normal signup therefore remains unproven until the owner configures custom SMTP and a readable mailbox (3.4) or the hourly quota resets; no hosted setting was changed. Hosted verification and password reset remain unproven. | Configure SMTP/Resend and the templates (3.4), then complete a real signup→verify→sign-in→reset journey. |
| 3.7 | 3 | Protect all private routes and APIs | partial | Critical | 3.5 | Middleware and ownership helpers exist. 15 Nov 2026: the new lifecycle routes (`export`, `sign-out-everywhere`, `DELETE account`) are covered by signed-out 401 checks in `auth:supabase:test`, and the admin matrix still returns 401 anonymous / 403 ordinary. A full per-route matrix for the journal and billing APIs with expired and cross-user sessions is still outstanding. | Extend the signed-out/expired/cross-user matrix to every private route. |
| 3.8 | 3 | Prove server-side ownership and RLS together | incomplete | Critical | 2.4, 3.5 | Local RLS tests exist; no hosted two-user read/write isolation proof. | Test direct Supabase access and app APIs with two accounts. |
| 3.9 | 3 | Provision and verify administrator access | Complete | Critical | 3.5 | 10 Nov 2026: a temporary administrator was created server-side and inserted into `admin_users` (never through the frontend, never by promoting a test account). `isSupabaseAdmin()` true; 6/6 read-only admin endpoints 200; ordinary accounts 403 `administrator_required`; break-glass also 6/6. The temporary admin was removed afterwards, so no standing administrator exists. | 14 Nov 2026: `thalioldmeadow@gmail.com` promoted with `admin:provision --apply` (never creates an account, refuses fixture addresses); `admin:endpoints --mutations` 19/19 PASS with anonymous 401 and ordinary 403; `accounts:rls` 40/40 including the exact-administrator check. Break-glass `AI_ADMIN_TOKEN` retired the same day; only the Supabase JWT + `admin_users` path remains. |
| 3.10 | 3 | Verify admin audit logging | Complete | High | 3.9 | 10 Nov 2026: a real credit adjustment on a disposable account increased `admin_audit_log` and produced a `credit_transactions` row (kind `admin_adjustment`, 100→125); invalid and unauthorised attempts were refused and left the balance unchanged; the append-only rows survived cleanup. Evidence: `npx tsx scripts/verify-admin-mutations.ts`. | Extend audit assertions to settings, spending and reconciliation mutations. |
| 3.11 | 3 | Security headers and CSP | Complete | High | — | CSP, frame denial, nosniff, referrer and permissions policies are configured in `server.ts` and verified in the production bundle. 15 Nov 2026 audit found HSTS was documented but never sent; it is now emitted for HTTPS requests (`max-age=31536000; includeSubDomains`) and withheld over plain HTTP, verified with `X-Forwarded-Proto: https`. | Keep CSP in sync with every new external asset. |
| 3.12 | 3 | Input validation, same-origin checks and rate limiting | Complete | High | — | Server-side validation, same-origin mutation checks and AI limits are implemented and covered by tests. | Re-test after auth cutover. |
| 3.13 | 3 | Account deletion, export and session cleanup | Complete | High | 3.5, 2.14 | No complete self-service deletion/export path covering auth, profile, wallet, journal, usage and billing records. 10 Nov 2026: deletion of a test account referenced by `admin_audit_log` fails with `Database error deleting user` — the `ON DELETE SET NULL` foreign keys require an UPDATE that the append-only `prevent_admin_audit_mutation` trigger rejects. Two disposable `pbj.*.mutation.*@example.com` fixtures remain for this reason; their administrator privilege was removed. The schema fix is migration 11 (local 27/27, applied to hosted 10 Nov 2026); the fixtures remain only because deleting them needs separate approval. | 10 Nov 2026: migration 11 (`20261110000200_audit_log_account_deletion`) permits one-way redaction of audit references and redacts them from a `BEFORE DELETE` trigger on `profiles`; `npm run accounts:deletion:test` passes 27/27 on disposable accounts and the rollback is rehearsed, and the migration was applied to hosted on 10 Nov 2026, where a disposable account referenced by a real audit row was deleted and verified. 10 Nov 2026: the two approved mutation fixtures were deleted hosted (9→7 accounts); both audit rows were preserved with their evidence intact and all reference fields redacted. 14 Nov 2026: the remaining five audit/trigger fixtures were deleted after identity checks (7→2 accounts, only the two real accounts remain, 8 tombstones total, no residual profile, administrator or audit reference). 15 Nov 2026: self-service lifecycle implemented. `GET /api/auth/export` returns the account's profile, wallet, subscription, credit requests/transactions, AI usage and vault ciphertext as an attachment with no verifier or token; `POST /api/auth/sign-out-everywhere` enforces a per-user revocation cutoff and a global Supabase logout; `DELETE /api/auth/account` requires `{"confirm":"DELETE"}`, deletes the Supabase user (cascade plus audit redaction), revokes sessions and clears the cookie, then the client wipes the local vault. Administrator accounts are refused with `409 administrator_account_protected`. Tests: `auth:supabase:test` (now 74/74) and `auth:test` 33/33. 15 Nov 2026 hosted verification with two disposable accounts (`scripts/verify-account-lifecycle-hosted.ts`, 40/40): export matched the database for every collection, included no other account or credential, deletion removed 12 user-owned tables' rows, preserved audit evidence with only the reference redacted, added one tombstone, rejected the dead cookie and login, and left the other account untouched. **19 Nov 2026 — deletion audit and hardening.** The audit found three gaps: (1) a `2xx` from GoTrue was treated as proof of erasure with no read-back; (2) `ai_spend_counters`/`ai_safety_daily` rows are keyed by `scope_id = user_id::text` with no foreign key, so deleting the identity left the account UUID and its spend totals behind; (3) the client ran local cleanup after the server call without containment, so a localStorage/IndexedDB failure after a successful server deletion surfaced as “the account could not be deleted”, left the deleted account on screen, and forced `hasAccounts` to false even when another local account existed. Fixed server-side without a migration: the route now reads the profile and the user-scoped counters back, deletes a residual profile (which cascades) and the counters, reports `503 account_deletion_incomplete` while still revoking every session if anything remains, returns `verified: false` with a truthful message when the read-back is unavailable, and leaves the account and session untouched on a GoTrue failure so the user can retry. The client now removes the welcome-flow marker under the server id and a pending sign-up email that belongs to the deleted account, clears the sync engine's in-memory keys/wraps/cache, always completes sign-out, keeps another local account reachable, and shows a one-time confirmation on the sign-in screen. Live verification on the disposable project: 2 synthetic accounts, 8 encrypted collections synced from device 1, a second independent origin enrolled and pulling all 8, and 2 offline edits queued there; confirm/cancel/wrong-case inert; a one-shot transport failure left everything intact; deletion succeeded with zero rows remaining in 17 user-owned tables (including counters), the audit rows redacted, a tombstone written, B untouched and the auth record gone; the second device got 401 on `/api/auth/me`, pull and re-enrol and could not sign in, while its own ciphertext and queue remained as documented. Both fixtures were then deleted through the same route, ending at 0 auth users and 0 public rows. | Done. Documented limits: no password step-up for deletion; other devices, exports and backups are outside its reach. |
| 3.14 | 3 | Secrets and environment hygiene | Complete | Critical | — | Server secrets are not sent to the browser; RevenueCat exposes only a public sandbox key; no service-role key is in client code. | Rotate any exposed development secret before production. |
| 3.15 | 3 | Session revocation store lifecycle | partial | Medium | 3.1 | The mode-0600 revocation store is written on logout, password reset, password change and the `sign-out-everywhere` cutoff; expired session entries are pruned on write. 15 Nov 2026 hosted (`accounts:lifecycle` 40/40): two sessions issued, both revoked by sign-out-everywhere, a session minted immediately afterwards still worked, password change revoked the old session and kept the caller signed in, logout blocked `/me` and `/export`. The same-millisecond cutoff edge is fixed by dating new sessions strictly after the cutoff. Restart persistence and a long-running expiry observation remain unverified. | Observe the store across a restart and an expiry cycle. |
| 3.16 | 3 | Allow required remote images and timer audio through CSP | incomplete | Medium | 3.11 | `img-src` excludes `picsum.photos` used by meal/workout/recipe fallbacks; `media-src 'self' blob:` blocks the Mixkit timer sound in `Routines.tsx`. | Host assets locally or add narrowly scoped CSP sources. |

| 3.17 | 3 | Hosted registration lifecycle verification | Complete | Critical | 3.5 | 15 Nov 2026: `npm run accounts:registration` created one disposable hosted account through `/api/auth/register` and checked 22 facts: one Supabase user, one profile, one wallet (free, 100/100), one Free/SANDBOX subscription, zero signup transactions, browser-supplied plan/credit fields ignored, duplicate registration non-enumerating with no new rows, an HttpOnly/SameSite=Strict app session for the same hosted user, logout rejecting the old cookie, password sign-in, and `42501` refusals for balance update, subscription insert and `create_profile_and_wallet`. Cleanup deleted the account and the cascade left 0 profile/wallet/subscription rows. | Re-run after any trigger, RLS or registration change. |

| 3.18 | 3 | Signed-in password management | Complete | High | 3.1 | 15 Nov 2026: `POST /api/auth/change-password` proves the current password through Supabase, sets the new one with the service role, revokes every session and reissues the caller's cookie. Settings → Account exposes it with current/new/confirm fields. `auth:supabase:test` covers wrong current password (`401`), mismatch, short password, revoked old cookie, revoked other device, old password refusal and new password success; hosted run verified the same behaviour. | Done. |
| 3.19 | 3 | Hosted RLS and storage matrix | Complete | Critical | 2.4 | 15 Nov 2026: `security:rls-catalog` 20 tables all RLS-enabled, 14 policies matching migrations, no anon grants, no authenticated write grant on financial tables, 10 sensitive RPCs service-role only; `accounts:rls` 40/40 with the admin AAL1 session correctly refused `mfa_required`. No Supabase Storage buckets exist (journal ciphertext lives in `vault_records`), so there are no private objects to police. | Re-run after any policy, grant or bucket change. |
| 3.20 | 3 | Production hosting audit | partial | High | 3.11 | 15 Nov 2026: production bundle boots locally (`node dist/server.cjs`), `/api/auth/config` 200, CSP/frame/nosniff/referrer verified, HSTS added and verified for forwarded HTTPS. No host, container, process manager or CI pipeline exists; `data/` needs a persistent filesystem. | Choose a Node host, supply secrets and DNS, set `APP_ORIGIN` to the served origin, and add a health check. |

**Security strengths to preserve:** server-mediated Supabase sessions, encrypted HttpOnly cookies, generic auth errors, server-side ownership checks, same-origin mutation protection, constant-time break-glass comparison, no prompts or note contents in admin responses, and no service-role key in browser code.

---

## 5. Stage 4 — Credits and subscriptions

| ID | Stage | Task | Status | Priority | Dependencies | Evidence / acceptance | Next action |
|---|---|---|---|---|---|---|---|
| 4.1 | 4 | Document credit rules, plans and pricing | partial | High | 1.4 | Rules exist in config, migrations and tests, but there is no single operator-facing credit specification covering grants, reservations, refunds, expiry and plan changes. | Publish one credit rules document and link it here. |
| 4.2 | 4 | Enforce one wallet per user | Complete | Critical | 2.1 | Supabase wallet keyed by `user_id`; idempotent `ensure_wallet`; repeated registration/login tests. | Verify on hosted with repeated auth calls. |
| 4.3 | 4 | Atomic reserve, settle and refund | Complete | Critical | 4.2 | Local ledger and database-function tests cover reservation and settlement behaviour. | Run the same concurrency proof against hosted Postgres. |
| 4.4 | 4 | Idempotency and concurrent request safety | partial | Critical | 4.3 | Concurrency suites exist locally; no hosted race test with real HTTP requests. | Execute a bounded concurrent request test and verify one charge per request. |
| 4.5 | 4 | Do not charge failed or refused AI requests | Complete | Critical | 4.3 | Failed-request and spend-rejection tests pass. | Re-test with a live provider failure. |
| 4.6 | 4 | Make Supabase the live wallet ledger | blocked | Critical | 2.7, 3.5 | The live app uses the JSON ledger; Supabase wallet/credit tables are effectively empty; two local wallets remain. | Reconcile identities and wallets, backfill, then switch reads and writes in one controlled cutover. |
| 4.7 | 4 | Preserve balances through migration | blocked | Critical | 4.6 | No verified one-to-one legacy-wallet mapping; migration test fails because of the second wallet. | Produce a reconciliation report and obtain sign-off before moving balances. |
| 4.8 | 4 | Verify balance, history and low-credit UI | partial | High | 4.6 | Balance display exists; complete transaction history and low-balance/paywall states are not proven against the canonical ledger. | Test empty, low, exhausted and refunded states. |
| 4.9 | 4 | Admin credit adjustments and settings | partial | High | 3.10, 4.6 | Admin credit-management routes and tests exist; no live admin user and no hosted credit rows. | Exercise adjustment, plan change and audit against a test account. |
| 4.10 | 4 | Reconcile wallet fields with subscription records | partial | High | 3.5, 4.6 | Local wallet carries plan/subscription fields while Supabase has a separate subscriptions table; RevenueCat linkage is unpopulated. | Choose one subscription source and make wallet reads derive from it. |
| 4.11 | 4 | Verify RevenueCat purchase-to-credit lifecycle | blocked | High | 3.5, 4.6 | Sandbox checkout opens and products load, but no purchase has been completed and webhook verification is not configured. | Complete a sandbox purchase and verify entitlement, subscription row and credit grant. |
| 4.12 | 4 | Ensure failed payment and expiry behaviour | incomplete | High | 4.10, 4.11 | No verified downgrade, grace-period, expiry or refund path for credits and plan state. | Define and test each billing state transition. |

**Stage 4 acceptance gap:** atomic credit mechanics are tested, but the live ledger is still the JSON one. Supabase being present does not mean credits are running on Supabase.

---

## 6. Stage 5 — AI provider, agent and safety

| ID | Stage | Task | Status | Priority | Dependencies | Evidence / acceptance | Next action |
|---|---|---|---|---|---|---|---|
| 5.1 | 5 | Configure at least one live AI provider | partial | Critical | — | OpenAI key is present but `OPENAI_ENABLED=false`; no active provider means the coach cannot answer. | Choose the launch provider and enable one model deliberately. |
| 5.2 | 5 | Activate AI globally | blocked | Critical | 5.1, 4.6 | `AI_ENABLED=false`; no provider is active; credit cutover is incomplete. | Activate only after credits and auth are canonical. |
| 5.3 | 5 | Secure AI gateway and provider routing | Complete | Critical | 5.1 | Server-only provider calls, timeouts, model allowlist, feature routing, fallback and redaction are implemented and tested. | Add a live provider contract test. |
| 5.4 | 5 | Enforce credits and spending controls per request | partial | Critical | 5.3, 4.6 | Local reservation/settlement and spend-limit tests pass; hosted ledger is not live. | Re-run against the hosted wallet and a live provider error. |
| 5.5 | 5 | Controlled app actions and tool layer | Complete | High | 3.5 | AI actions are whitelisted and scoped; unsupported actions are refused. | Add live-model tool-selection tests. |
| 5.6 | 5 | Destructive-action confirmation | Complete | Critical | 5.5 | Confirmation tests exist for actions that require explicit approval. | Verify the confirmation survives a page refresh. |
| 5.7 | 5 | Context, verified facts and user scoping | Complete | High | 5.3 | Context builders and verified facts are separated; prompts are scoped to the user. | Add a cross-user context-leak regression test. |
| 5.8 | 5 | Memory controls and user disablement | Complete | High | 5.3 | Memory read/write/delete controls and per-user disable path exist with tests. | Verify controls in the live UI. |
| 5.9 | 5 | Safety, refusal and prompt-injection handling | Complete | High | 5.3 | Safety and injection tests pass; model output is not treated as trusted. | Add adversarial cases for app actions and memory. |
| 5.10 | 5 | End-to-end live coach test | blocked | Critical | 5.2, 4.6 | No live AI request has been made; chat is disabled without a provider. | Run a scripted request that consumes credits once and returns a safe answer. |
| 5.11 | 5 | Provider fallback and outage handling | Complete | High | 5.1 | Fallback ordering and failure tests exist. | Test one real timeout/rate-limit path. |
| 5.12 | 5 | Usage, cost and observability | partial | High | 5.2 | JSON usage has 0 requests; Supabase usage tables are empty; admin panels read different sources. | Send one traced request and verify usage, cost and credit rows agree. |
| 5.13 | 5 | Model pricing and budget enforcement | partial | Critical | 5.1 | Unpriced models produce an admin warning; no live model spend has been observed. | Attach verified prices and test budget refusal at the boundary. |
| 5.14 | 5 | Gemini integration required by the roadmap | incomplete | High | 5.1 | No Gemini provider exists; current providers are Freebuff, OpenAI and Hugging Face. | Decide whether Gemini is required for launch; if yes, implement and test it, otherwise record an approved scope change. |
| 5.15 | 5 | AI Coach UI states | partial | High | 5.2 | Chat UI exists but cannot produce a live answer while AI is disabled. | Verify ready, disabled, no-credit, rate-limited and provider-error states. |

**Important:** the AI architecture is substantially built and well tested in isolation. The blocker is activation and ledger integration, not the absence of a design.

---

## 7. Stage 6 — `/admin/ai` operator dashboard

| ID | Stage | Task | Status | Priority | Dependencies | Evidence / acceptance | Next action |
|---|---|---|---|---|---|---|---|
| 6.1 | 6 | Build the admin dashboard UI and client | Complete | High | 1.4 | `/admin/ai` page, tabs, API client, loading and error states. Browser verification completed 15 Nov 2026 by the account holder: anonymous sign-in screen, Gmail administrator sign-in, real hosted data, an authorised action with its audit record, Outlook refusal, sign-out and sign-in again. | Done. |
| 6.2 | 6 | Require a real administrator identity | Complete | Critical | 3.9 | 10 Nov 2026: verified with a temporary `admin_users` member — 401 anonymous, 403 for two ordinary accounts, 200 for the administrator on `/overview`, `/spending`, `/analytics`, `/monitoring`, `/credits/supabase`. The temporary admin was removed, so this is not yet a standing capability. | 14 Nov 2026: permanent administrator provisioned (`thalioldmeadow@gmail.com`, `admin_users`=1); 19/19 admin routes verified, ordinary Outlook account still 403; break-glass retained pending approval. |
| 6.3 | 6 | Live overview from one source of truth | partial | High | 2.8 | `buildOverview` reads JSON configuration/usage, while Supabase overview and analytics are separate routes. | Unify the overview on the canonical stores. |
| 6.4 | 6 | Usage analytics | incomplete | Critical | 2.8 | Supabase analytics has no usage events; `ai:admin:analytics:test` fails 15/44 because of a hard-coded date range. | Seed relative fixtures, fix the test, and verify with real usage. |
| 6.5 | 6 | Per-user activity and security monitoring | partial | High | 2.8, 3.5 | Monitoring falls back to local JSON; Supabase activity is empty; local mode has documented blind spots. | Backfill or generate hosted events and verify user drill-down. |
| 6.6 | 6 | Credit balances, transactions and adjustments | partial | High | 4.6 | Supabase credit-management views exist but the live ledger is JSON and hosted credit tables are empty. | Cut over credits, then verify balances and adjustments. |
| 6.8 | 6 | Administrator multi-factor authentication | Complete | Critical | 6.2 | Server requires AAL2 when the administrator has a verified TOTP factor, checks factors with the service role (fail closed), and keeps admin_users as the only source of administrator rights. Dashboard has TOTP enrollment and challenge panels. `ai:admin:mfa:test` 12/12. Hosted verification 15 Nov 2026: Gmail administrator enrolled (factor `77bc291e…`, status verified); a minted AAL1 session is refused `403 mfa_required`; the account holder confirmed the dashboard loads after AAL2 and a fresh login demands a code. Recovery (`admin:mfa:recovery`) now reads factors from the single-user endpoint because `listUsers()` omits them, and refuses non-admins. | Mandatory MFA enabled 15 Nov 2026 with owner approval: AAL1 sessions get 403, the 19-route hosted probe reports PASS (MFA enforced for AAL1) on every route, and the browser shows the authenticator challenge instead of the dashboard. | Done. |
| 6.9 | 6 | Administrator settings validation | Complete | Critical | 6.2 | Allowlists per mutation endpoint reject unknown keys with `unknown_settings_key`; types and ranges are enforced instead of clamped; confirmation still required for spending limits and pause. `ai:admin:settings:test` 29/29 covers unknown keys, bad types, ranges, missing confirmation, malformed bodies, audit accuracy and unchanged state after refusal. | Done. |
| 6.10 | 6 | Administrator mutation protection | Complete | High | 6.2 | Per-administrator fixed-window limit (60/min, `ADMIN_MUTATION_LIMIT` override, reads exempt), 429 with `Retry-After`; credit adjustments idempotent by `requestId`; rejected requests write nothing and are audited as failures. Topology audit 15 Nov 2026: exactly one server process listening on 3000 (no pm2, container manifest or cluster), so an in-memory limiter is correct; scaling to multiple instances would need shared state. | None. |
| 6.11 | 6 | Administrator lifecycle and revocation | Complete | Critical | 6.2 | `admin_users` is re-read on every request, so revocation is immediate even for a still-valid token (tested); MFA state recomputed per request; recovery refuses non-admins and needs the service credential. | Review `admin_users` when roles change; no automatic expiry. |
**Stage 6 hardening status (15 Nov 2026):** administrator dashboard, Supabase sign-in, MFA enrollment and mandatory enforcement, settings validation, mutation rate limiting, revocation checks and recovery are all implemented and verified. Remaining known limitations are listed in `docs/security-verification.md`.

| 6.7 | 6 | Spending controls and emergency pause | partial | Critical | 5.3, 3.10 | Spending settings and pause controls exist; the audit test fails because a mutation is sent without confirmation fields. | Fix the client/test contract and verify the control changes request behaviour. |
| 6.8 | 6 | Audit every admin mutation | Complete | Critical | 3.10 | 10 Nov 2026: an authorised adjustment on a disposable account was written to `admin_audit_log` with actor, target and success; the duplicate replay was idempotent; zero-delta, over-ceiling, short-reason, malformed-id and unknown-user attempts were rejected (`bad_adjustment_amount`, `adjustment_reason_required`, `bad_user_id`, `wallet_not_found`) without moving a balance. Evidence: `scripts/verify-admin-mutations.ts`. | Add coverage for settings, spending and reconciliation mutations. |
| 6.9 | 6 | Model and feature configuration | Complete | High | 6.2 | Settings patch, preview, validation and restore tests exist. | Verify one live change and restore through the UI. |
| 6.10 | 6 | Live dashboard acceptance | blocked | Critical | 6.2, 4.7, 5.2 | Dashboard cannot be accepted while admin access, credits and AI are not live. | Run a full operator journey after the upstream gates close. |
| 6.11 | 6 | Alert review workflow | Complete | Medium | 6.5 | Alert normalisation, review status and note limits have tests. | Verify persistence and audit on hosted data. |
| 6.12 | 6 | Dashboard identity and data consistency | partial | High | 6.2, 6.3 | The page can show local configuration and Supabase analytics side by side, which can disagree. | Label the source or consolidate it; never present mixed sources as one truth. |

**Stage 6 acceptance gap:** the dashboard is a capable shell, but its most important panels are not yet an authoritative operational view because the underlying auth, credit and usage planes are split.

---

## 8. Frontend inventory and broken user journeys

| Area / route | Status | Verified finding | Priority |
|---|---|---|---|
| Home and navigation shell | Complete | Routes render; protected shell and local-first experience are present. | — |
| Plan hub | partial | “Start Workout” has no handler; dead calendar/modal code remains. | High |
| Workout detail | partial | “Begin Session” has no handler; “Re-schedule” navigates without `pendingWorkout`, so the assign screen cannot load the workout. | High |
| Meal detail | partial | “Add to another day” navigates without `pendingMeal`; “Add to List” only navigates and does not persist an add. | High |
| Assign meal / assign workout | partial | Both require `sessionStorage` data that the broken navigation paths do not set. | High |
| Recipes and food images | partial | Remote `picsum.photos` fallback images are blocked by the current `img-src` CSP. | Medium |
| Workout and meal photos | partial | Same external-image CSP mismatch on detail screens and `AddMeal`. | Medium |
| Routines and timer | partial | Routine/timer flows work locally, but the external Mixkit ding is blocked by `media-src`. | Medium |
| Encrypted journal | partial | Local encrypted vault works; the `__adopted` marker is parsed as a record, producing an `atob` console error; no server sync. | High |
| Budgeting and transactions | partial | Local-vault only; no verified account-level persistence or migration. | High |
| Lists | partial | Local list interactions exist; the meal “Add to List” journey is incomplete. | Medium |
| Challenges | Complete | Local challenge UI and interactions render in the local-first app. | — |
| AI Coach | blocked | UI is present, but `AI_ENABLED=false` and no provider is active. | Critical |
| Settings and billing | partial | Account, AI and RevenueCat panels exist; sandbox checkout opens; no purchase completed. | High |
| Health | incomplete | Apple Health integration surfaces are placeholders. | High |
| Calendar | incomplete | Google Calendar remains disabled and has no verified connection. | Medium |
| Admin AI | partial | UI and APIs exist; no admin identity, and data sources disagree. | Critical |
| Auth screens | partial | Screens and server flows exist; the live provider is legacy password auth with verification off. | Critical |
| Legal pages | Complete | Pages render and are reachable. | — |

### Broken or incomplete journeys to fix

1. **Start a workout:** no action from the Plan hub.
2. **Begin a workout session:** no action from workout detail.
3. **Move a meal to another day:** destination screen has no pending meal payload.
4. **Re-schedule a workout:** destination screen has no pending workout payload.
5. **Add a meal to a list:** navigation only; no confirmed persistence.
6. **Use Apple Health:** placeholders only.
7. **Use Google Calendar:** disabled.
8. **Ask the AI Coach:** disabled without an active provider.
9. **Sign in through Supabase:** built but not activated.
10. **Administer AI:** no real admin identity or canonical data view.

---

## 9. Duplicate systems and canonical targets

| Capability | Current duplicate / split | Risk | Canonical target |
|---|---|---|---|
| Authentication | Supabase Auth versus `data/auth.json` legacy password accounts | Two identities for the same person; admin and wallet ownership become ambiguous. | Supabase Auth, with legacy accounts explicitly migrated or retired. |
| Credit wallets | Local `data/ai-credits.json` versus Supabase wallets/transactions | Wrong balance, double grant or uncharged request. | Supabase wallet and transaction ledger. |
| AI usage | Local `data/ai-usage.json` versus Supabase usage events | Admin totals, analytics and monitoring disagree. | Supabase usage events emitted from the request path. |
| AI settings | Local JSON overrides versus Supabase `ai_settings` | An operator change may affect only one admin surface. | One settings store with explicit cache/versioning. |
| Subscriptions | Wallet plan fields versus Supabase subscriptions versus RevenueCat | Plan, entitlement and credits drift apart. | RevenueCat entitlement plus Supabase subscription projection. |
| Admin audit | Supabase audit versus local JSON fallback | Missing or duplicated audit evidence. | Supabase audit; local fallback only when explicitly degraded and labelled. |
| Admin overview | JSON overview versus Supabase overview/analytics routes | The dashboard can present conflicting numbers. | One source per metric, stated in the response/UI. |
| Budgeting | Local encrypted vault versus unused server persistence | Data is device-bound and absent after reinstall. | Product decision: local-only by design, or synced with ownership and encryption rules. |
| Journal | Browser-local encrypted vault versus intended account experience | No multi-device recovery; deletion/export story is unclear. | Product decision, documented and tested. |
| Deployment | Express/Supabase server; the incompatible GitHub Pages workflow was removed | No static workflow remains; a Node host with persistent storage and secrets is still required. | A Node-capable host or an explicitly static build with no server features. |

---

## 10. Security and configuration findings

| ID | Finding | Impact | Priority | Required action |
|---|---|---|---|---|
| S1 | Live auth is still the legacy password provider; Supabase Auth is off. | No proven hosted identity, verification or admin session. | Critical | Activate and verify Supabase Auth on hosted infrastructure. |
| S2 | `admin_users` has zero rows. | Normal admin access cannot work; only break-glass may remain. | Critical | Provision the first admin through a controlled procedure. |
| S3 | Two local credit wallets exist; the migration test expects one. | Ambiguous ownership and balance migration risk. | Critical | Reconcile wallets before cutover. |
| S4 | Hosted RLS has not been proven with two real users. | Cross-user access could exist despite local tests. | Critical | Execute a two-account isolation matrix. |
| S5 | RevenueCat webhook verification is not configured. | Entitlements cannot be trusted from a webhook in production. | High | Configure the secret and verify a signed webhook. |
| S6 | GitHub Pages deployment cannot run Express or Supabase APIs. | Resolved 5 Nov 2026: the Pages workflow was removed; README and `docs/deployment.md` now require a Node/Express host. External cleanup completed and verified 5 Nov 2026: GitHub Pages disabled (Pages API returns 404 and repository `has_pages = false`, so no Pages site is configured) and the remote `gh-pages` branch deleted (`git ls-remote --heads origin` lists `main` only). Remote `main` and the application source are intact. No production deployment was performed. | — | Nothing further; re-check only if a static host is proposed again. |
| S7 | CSP blocks external meal/workout images and the routine ding. | Visible broken media and no timer sound. | Medium | Self-host assets or narrow the CSP. |
| S8 | Mood/theme settings live outside the encrypted vault. | Some preferences are readable in plain browser storage. | Low | Decide whether they are sensitive; move them if required. |
| S9 | No complete account deletion/export path. | Resolved 15 Nov 2026: authenticated account export, typed-confirmation deletion with cascade and audit redaction, and sign-out-everywhere are implemented in the server and Settings, with `auth:supabase:test` 61/61 and `auth:test` 33/33. Retention windows for backups are still an operator policy decision. | — | Record the backup retention window in `docs/backup-restore.md` before launch. |
| S10 | Version-control checkpoint was missing. | Resolved 5 Nov 2026: Git initialised; initial commit `316c640`; `.gitignore` commit `ed50ec4`; remote `origin/main` still at `316c640`. | — | Push the approved commit and keep the remote current. |
| S11 | Build produces a 2.2 MB client chunk. | Slower first load, especially on mobile. | Low | Add route-level code splitting after correctness work. |
| S12 | No aggregate test command or CI tests. | Regressions can ship without a release gate. | High | Add `npm test` and run it in CI. |

### Configuration state

| Integration | State | Consequence |
|---|---|---|
| Supabase database | Connected; schema applied | Foundation exists, but it is not the live source for auth, credits or usage. |
| Supabase Auth | Implemented but disabled | Legacy password auth remains live. |
| Email verification | Off | Accounts can be created without the intended verification gate. |
| AI global switch | Off | AI Coach is unavailable. |
| OpenAI | Key present, provider disabled | No live AI request. |
| Gemini | Not integrated | Roadmap expectation is unmet or needs an approved scope change. |
| Hugging Face | Provider code exists; not active | Not part of the live answer path. |
| RevenueCat | Sandbox public key; checkout enabled | Purchase UI works; no completed purchase or hosted Paywall. |
| RevenueCat webhook | Not configured | Server cannot verify entitlement events. |
| Admin identity | No admin user | `/admin/ai` cannot be accepted with normal access. |
| Google Calendar | Disabled | Calendar journey is unavailable. |
| Apple Health | Placeholder | Health integration is not functional. |
| GitHub Pages | Workflow removed | No static deployment path remains; a Node host is still unselected. |

---

## 11. Test coverage gaps

| Gap | Why it matters | Priority |
|---|---|---|
| No aggregate `npm test` | Test results depend on remembering many individual commands. | High |
| No CI test job | A passing local build does not gate deployment. | High |
| No hosted auth E2E | Mocks cannot prove cookies, redirects, email verification or revocation. | Critical |
| No two-account hosted RLS test | Local database tests do not prove the hosted security boundary. | Critical |
| No executed hosted concurrency test | `supabase:concurrency:test` skipped because `SUPABASE_TEST_DB_URL` is unset. | Critical |
| No admin acceptance test | The normal admin identity path has never been exercised. | Critical |
| No live AI contract test | Provider routing and cost accounting are unproven in production. | High |
| No live RevenueCat webhook test | Entitlement and credit reconciliation are unproven. | High |
| No browser journey test | Broken Start Workout, Begin Session and re-scheduling paths were found manually. | High |
| No migration rollback test | Recovery is documented but not rehearsed. | High |
| Analytics fixture depends on a fixed date | The suite fails as the calendar moves and hides real regressions. | Medium |
| Audit mutation test omits required confirmation fields | It reports failure against a correctly guarded endpoint. | Medium |
| No accessibility or viewport regression baseline | Mobile and keyboard use are unverified. | Medium |

---

## 12. Recommended remediation order

### Gate A — Make the baseline safe

1. **1.10** Initialise Git and commit the audited baseline. **Complete.**
2. **2.12–2.13** Write and rehearse migration rollback and database restore. **Both complete: the dump was restored into a disposable cluster, and the newest migration's down file was rehearsed to an identical schema fingerprint with rows preserved.**
3. **1.9** Correct stale documentation so operators are not following the wrong deployment or migration model. **Complete.**
4. **S6** Remove or replace the GitHub Pages deployment path. **Complete and verified externally: Pages disabled, remote `gh-pages` deleted, remote `main` intact.**

**Gate A status: complete and verified (5 November 2026).** Documentation, deployment hygiene, application/local backup, hosted Supabase backup and restore, browser-vault decryption, the migration rollback rehearsal, and the external GitHub Pages/`gh-pages` cleanup are all done and evidenced. Remaining work belongs to Gate B and later: Supabase acceptance (identity, ownership, RLS with two accounts), not Gate A.

### Gate B — Establish identity and ownership

1. **3.5–3.6** Activate Supabase Auth and complete a real registration, verification, login, refresh, logout and reset journey.
2. **2.6** Decide the fate of the legacy account: migrate, link or retire.
3. **2.7** Reconcile the two local wallets and make the migration test deterministic.
4. **3.9** Provision the first real admin and verify least-privilege access.
5. **2.4 / 3.8** Prove hosted RLS and API ownership with two accounts.

### Gate C — Cut over to one ledger

1. **2.8** Choose canonical stores for usage and AI settings.
2. **4.6–4.7** Backfill balances and switch wallet reads/writes to Supabase.
3. **4.4** Run concurrent HTTP requests and prove one charge per request.
4. **4.8 / 4.9** Verify balance, history, low-credit states and admin adjustments.
5. **6.3 / 6.4** Make overview, analytics, monitoring and credits agree.

### Gate D — Activate AI

1. **5.1** Choose and enable one provider.
2. **5.2** Enable AI only after Gate C.
3. **5.10** Run a scripted live coach request.
4. **5.12 / 5.13** Verify usage, cost, credit charge and budget refusal.
5. **5.15** Verify disabled, no-credit, rate-limited and provider-error UI states.

### Gate E — Make the admin dashboard acceptable

1. **3.10 / 6.8** Verify attempt and success audit records.
2. **6.2** Sign in as the provisioned admin.
3. **6.7** Change a spending control and observe the real request path change.
4. **6.9** Change and restore a model setting.
5. **6.10** Complete the operator acceptance run.

### Gate F — Repair the product journeys

1. Start Workout and Begin Session.
2. Meal and workout re-scheduling with explicit payloads.
3. Add to List persistence.
4. CSP-safe images and timer audio.
5. Apple Health and Google Calendar, or formally remove them from the launch promise.

---

## 13. Open decisions

| Decision | Why it blocks progress | Recommended default |
|---|---|---|
| Is Supabase Auth the only account system? | Determines wallet ownership, admin access and migration. | Yes; migrate or retire legacy accounts. |
| Is the encrypted journal local-only or account-synced? | Determines Stage 2 storage, recovery and deletion design. | Keep local-only for launch if recovery limits are disclosed; do not imply cloud sync. |
| Which AI provider launches? | Blocks activation, pricing and live evaluation. | Enable one proven provider with verified model prices; defer Gemini unless it is a hard requirement. |
| Is GitHub Pages still a target? | Resolved 5 Nov 2026: the workflow is removed because it cannot serve the application. A Node host still needs to be selected. | No; use a Node-capable host and do not restore the static workflow. |
| What is the production billing path? | Sandbox checkout is not a launch-ready entitlement flow. | RevenueCat with verified webhook, hosted Paywall and tested downgrade/expiry states. |
| What data must be exportable/deletable? | Blocks privacy and retention acceptance. | Define the record set, then implement export and deletion for auth, profile, journal, usage and billing. |
| Who owns the first admin account? | Blocks Stage 6 acceptance. | One named operator, provisioned server-side, with audit enabled. |

---

## 14. Audit limitations

These items were **not** proven and must not be reported as working:

- No real Supabase registration, email delivery, verification callback or password reset was completed.
- No hosted two-account RLS isolation test was run.
- The real two-connection concurrency test was skipped because `SUPABASE_TEST_DB_URL` was unset.
- No real administrator signed into `/admin/ai`.
- No AI request was made because AI and all providers are disabled.
- No RevenueCat purchase was completed; no signed webhook was delivered.
- No production deployment was verified; the incompatible GitHub Pages workflow was removed, but no Node host has been selected or configured.
- No browser-level end-to-end or mobile viewport suite exists.
- Build and typecheck were verified, but the production server was not load-tested.
- The hosted Supabase backup was restored into a disposable local PostgreSQL 18.6 cluster on 5 Nov 2026 (20/20 tables, 25/25 FKs, 12/12 public rows, 0 orphan rows); the evidence file is `restore-rehearsal-local.txt`. Platform-level `anon`/`authenticated` grants are not in the dump and must be re-applied after a restore (2.13).
- The browser-vault backup is a point-in-time ciphertext export from `http://127.0.0.1:3100`. It was decrypt-verified with the real password on 5 Nov 2026 (2 collections, 2 records, PASS); it has no journal collection, so journal contents are not covered (2.13b).

## 15. Downstream context (Stages 7–10; not scored here)

The later roadmap stages depend on the gates above. Observed blockers:

- **Monetisation:** sandbox checkout only; no completed purchase, webhook verification, hosted Paywall or production keys.
- **Distribution:** there is no verified Node-capable production host. The incompatible GitHub Pages workflow has been removed, but the Node host, TLS, DNS and secrets still need to be supplied.
- **Lifecycle messaging:** email verification is off and no broader transactional email flow is verified.
- **Retention and account lifecycle:** export, self-service deletion and sign-out-everywhere are implemented and tested locally (15 Nov 2026); the backup retention window and hosted end-to-end run remain open.
- **Cloud continuity:** journal and budget data are local-only, so a new device or cleared browser loses the experience unless the product explicitly treats that as local-first.

---

## 16. Stage 8 — Production hosting preparation

Status: **planned, not implemented.** No host purchased, no deployment, no hosted Supabase change.
Full runbook: `docs/production-deployment.md`.

| ID | Stage | Task | Status | Priority | Dependencies | Evidence / acceptance | Next action |
|---|---|---|---|---|---|---|---|
| 8.1 | 8 | Audit hosting dependencies | Complete | Critical | 3.20 | One Node process; static Vite bundle served by Express; Supabase over HTTPS; no uploads or Storage buckets; no background jobs or cron; local `data/` revocation store; optional AI/RevenueCat/Resend. | Re-check after any new dependency or file path. |
| 8.2 | 8 | Compare hosting providers | Complete | High | 8.1 | Render, Railway, Fly.io and a managed VPS compared for Node fit, persistent disk, GitHub deploys, TLS, secrets, logs, rollback, scaling and cost (prices checked 15 Nov 2026). Serverless ruled out: no persistent filesystem and no shared limiter. | Owner picks the provider. |
| 8.3 | 8 | Decide revocation-store approach | Complete for launch | Critical | 8.2 | File on a persistent disk is safe for a single instance (atomic writes, mode 0600, no tokens); a Supabase table is the path to multiple instances but needs a migration. Recommendation recorded, nothing migrated. | Approve disk-for-launch, or approve the Supabase migration. |
| 8.4 | 8 | Deployment preparation | Complete | High | 8.1 | `GET /api/health` (booleans only); production no longer reads `.env` without `ALLOW_LOCAL_ENV_FILE=true`; `.env.production.example` with placeholders; build/start commands, checklist, DNS/TLS plan and rollback recorded. | Execute the checklist once the host exists. |
| 8.5 | 8 | Frontend/backend deployment model | Complete | High | 8.4 | Same-origin single service recommended: cookies and the same-origin guard depend on it; splitting would need CORS and a second CSP origin. Production bundle boots locally and answers the health and auth-config routes. | None unless a CDN split is later required. |
| 8.6 | 8 | Domain/HTTPS plan | partial | Medium | 8.2 | Apex/`www` records, managed TLS, forced HTTPS, HSTS (implemented) and Supabase redirect URLs documented. Domain not purchased; no DNS exists. | Owner buys the domain and chooses the canonical origin. |
| 8.7 | 8 | Production registration blocker | blocked | Critical | 3.4 | Re-audited 19 Nov 2026: the project has a mailer but its default email quota is exhausted (`429 over_email_send_rate_limit` on a valid-format address); the reserved `.test` domain returns `400 email_address_invalid`, which the app used to mislabel as an expired link (fixed). `mailer_autoconfirm=false` and no SMTP configuration change were made. | Configure Resend SMTP and the token-hash templates (3.4), then verify one real signup with a readable mailbox. |

### Stage 8.1 — Deployment readiness implementation

Status: **implementation and tests complete; deployment NOT complete.** No Render service, domain,
DNS, TLS or hosted Supabase setting was created or changed.

| ID | Stage | Task | Status | Evidence | Remaining action |
|---|---|---|---|---|---|
| 8.1.1 | 8.1 | Shared `DATA_DIR` resolver | Complete | `server/dataDir.ts` resolves `DATA_DIR` or `<cwd>/data`; every runtime store (`supabase-sessions`, `auth`, `ai-credits`, `ai-usage`, `ai-settings*`, `admin-audit`) uses it; legacy credit importer default updated. | None. |
| 8.1.2 | 8.1 | Startup validation and fail-closed storage | Complete | Production requires an absolute `DATA_DIR`; missing/relative/non-directory/read-only paths exit 1 with a reason; missing directories are created 0700 and write-probed; no temp fallback. | Mount `/var/data` when the service is created. |
| 8.1.3 | 8.1 | Single-instance assumptions documented | Complete | Revocation, rate limits, usage ledger, credit balances, AI settings, audit fallback and caches listed in `docs/production-deployment.md` §4a, with what breaks at two instances. | Keep one instance; migrate before scaling. |
| 8.1.4 | 8.1 | Render configuration | Complete | `render.yaml` (starter, `npm ci && npm run build`, `npm start`, `/api/health`, disk `/var/data` 1 GB, one instance, secrets `sync: false`); `DATA_DIR` and production variables in `.env.production.example`. | Owner creates the service/disk and fills secrets. |
| 8.1.5 | 8.1 | DATA_DIR and restart tests | Complete | `npm run storage:test` 18/18: resolution, 0700 creation, file/read-only rejection, legacy session across restarts, revocation across restarts, 0600 files, no token in revocation file. | Re-run after storage changes. |
| 8.1.6 | 8.1 | Production startup and routing checks | Complete | With full env: health `ok` (`dataDirConfigured=true`), `/`, SPA route and `/api/auth/config` 200, foreign origin 403, CSP/HSTS/frame/nosniff/referrer present; without/relative/file/read-only `DATA_DIR` exit 1; pre-seeded revocation file unchanged across restart. | Repeat on Render after deploy. |
| 8.1.7 | 8.1 | Registration via Resend | blocked | `mailer_autoconfirm=false` + no SMTP → 503. Exact Resend/Supabase steps documented in `docs/production-deployment.md` §10; verification deliberately not weakened. | Configure SMTP + token-hash templates, then verify one real signup and reset. |

### Stage 8.2 — Production deployment audit

Status: **audit and preparation complete; deployment NOT started.** Read-only Supabase checks were
performed; no service, disk, domain, DNS, TLS or hosted setting was created or changed.

| ID | Stage | Task | Status | Evidence | Remaining action |
|---|---|---|---|---|---|
| 8.2.1 | 8.2 | Render blueprint audit | Complete | Node 24, Starter, build/start, `/api/health`, 1 GB disk at `/var/data`, `DATA_DIR`, secrets `sync:false` all correct. Fixed: explicit `numInstances: 1`; added missing public `VITE_SUPABASE_URL`/`VITE_SUPABASE_ANON_KEY` needed by the admin dashboard at build time. | Owner applies the blueprint after approval. |
| 8.2.2 | 8.2 | Environment variable inventory | Complete | `docs/deployment-readiness-8.2.md` §3 separates public, private, optional, dev-only and never-frontend values; template and blueprint updated. | Set values in Render; never paste `.env`. |
| 8.2.3 | 8.2 | Supabase readiness audit | partial | Live: auth settings 200, `mailer_autoconfirm=false`, signup enabled, email provider only, 0 Storage buckets. Prior evidence: 20 tables / 14 RLS policies / 33 functions, 40/40 two-account isolation, 40/40 lifecycle. Live RLS re-audit blocked (no read-only DB URL); backup plan unconfirmed. | Add read-only DB URL, re-run catalog; confirm backups; configure SMTP/redirects with approval. |
| 8.2.4 | 8.2 | Storage and backup strategy | Complete (documentation) | All stores under `DATA_DIR`; 0700/0600; atomic writes; Render daily disk snapshots (dashboard restore); Supabase is source of truth; offsite copy still manual. | Schedule offsite `DATA_DIR` copies; finish Supabase restore drill 2.13. |
| 8.2.5 | 8.2 | Single-instance safety | Complete | `numInstances: 1`; disk prevents scaling; dependencies (revocation, credits, usage, settings, rate limits, audit, legacy store) documented with what must move to Supabase first. | Do not scale until shared stores exist. |
| 8.2.6 | 8.2 | Security audit | partial | Headers, cookies, origin guard, fail-closed startup, MFA/AAL2, RLS design and secret hygiene pass. Findings: `trust proxy` missing (rate limiting uses proxy IP), health 200 while degraded, no error reporting, unverified Supabase backups, unused CSP hosts. | Implement `trust proxy` + tests; add uptime/error alerting; trim CSP later. |
| 8.2.7 | 8.2 | Deployment runbook | Complete | `docs/render-deployment-runbook.md`: 12 steps with approval gates, build-log diagnosis, health/auth/MFA/storage checks and rollback. | Execute after approval. |
| 8.2.8 | 8.2 | Readiness report and costs | Complete | Ready / ready-after-config / requires-implementation / requires-approval / not-ready matrix; costs $7 + $0.25/GB disk with sources. | Owner reviews and approves. |
| 8.2.9 | 8.2 | First deployment | blocked | No infrastructure exists; deployment requires approval and SMTP for registration. | Approve gates A–C and complete the runbook. |

### Stage 8.3 — Production security and reliability hardening

Status: **implementation and local tests complete; deployment NOT started.** No infrastructure,
hosted Supabase setting, migration, real user data or external monitoring was changed.

| ID | Stage | Task | Status | Evidence | Remaining action |
|---|---|---|---|---|---|
| 8.3.1 | 8.3 | Proxy trust and client identity | Complete | Numeric `TRUST_PROXY_HOPS` plus validated `CF-Connecting-IP`; every limiter/auth/AI/admin key uses `clientIp()`. `npm run proxy:test` 29/29 covers forged XFF, direct requests, invalid headers, 2-hop config and per-client budgets; `npm run config:test` rejects the header with zero hops. | Confirm Cloudflare's header and run the controlled forged-XFF check on the live service after deploy. |
| 8.3.2 | 8.3 | Mandatory production MFA guard | Complete | `productionConfigErrors()` refuses startup unless `ADMIN_MFA_REQUIRED=true`; production binary exits 1 on missing/false. Dev unaffected. `npm run config:test` 25/25; existing AAL2/unenrolled enforcement tests pass. | None. |
| 8.3.3 | 8.3 | Backup and recovery plan | Complete (local tool) | `scripts/backup-data-dir.mjs` (AES-256-CBC/PBKDF2, Node SHA-256, relative checksums, 0600, recursive-output refusal) tested 34/34 on disposable data, including tar/openssl/checksum failure cleanup and tamper/relocation checks; RPO/RTO, disk/Supabase loss scenarios and offsite requirements documented. | Offsite provider needs approval; Supabase restore drill 2.13. |
| 8.3.4 | 8.3 | Monitoring and alerting plan | Complete (plan) | `docs/monitoring-and-alerting.md`: signals, thresholds, logging rules, liveness vs readiness; no provider configured. | Choose uptime/error provider (account) after approval. |
| 8.3.5 | 8.3 | Readiness endpoint | Complete | `/api/ready` 200/503; `/api/health` liveness 200; no paths/secrets. `npm run health:test` 13/13 and live production smoke. | Point the external monitor at `/api/ready`. |
| 8.3.6 | 8.3 | Production configuration validation | Complete | Startup now requires Supabase auth, absolute writable `DATA_DIR`, `ADMIN_MFA_REQUIRED=true`, valid `APP_ORIGIN`, and validates proxy settings. | Set values in Render; never paste `.env`. |
| 8.3.7 | 8.3 | RLS read-only verification procedure | blocked | `docs/supabase-rls-audit.md` documents exact queries/access; live run still needs a read-only DB URL/role. Stage 7.3 evidence remains the last verified run. | Owner adds read-only URL/role; run catalog + two-account suite. |
| 8.3.8 | 8.3 | First deployment | blocked | No infrastructure, domain, SMTP or external monitor exists. | Approve Render/domain/Supabase gates and complete the runbook. |

**Stage 8 acceptance gap:** security and reliability hardening is implemented and tested locally.
Deployment remains blocked on owner approvals, Resend SMTP, a live RLS audit, Supabase backup
verification/restore drill, and choosing an external monitoring provider. Deployment is not
complete.

### Stage 8.4 — Production data protection, backups and disaster recovery

Status: **audit and local implementation complete; hosted backup/restore NOT verified.** No cloud
account, bucket, Render service/disk, DNS change, hosted Supabase setting, migration or upload was
created. Journal data remains browser-local (largest gap).

| ID | Stage | Task | Status | Evidence | Remaining action |
|---|---|---|---|---|---|
| 8.4.1 | 8.4 | Data inventory and ownership map | Complete | `docs/data-inventory.md` covers Supabase tables/Auth, Storage, `DATA_DIR`, legacy stores, credits, usage, audit, sessions, journal/vault, billing, config, secrets; marks duplicate/derived data and the browser-vs-`vault_records` gap. | Re-audit after any storage change. |
| 8.4.2 | 8.4 | Supabase backup coverage audit | partial | Official docs: paid plans only; Pro 7 days, Team 14, Enterprise 30; PITR add-on replaces daily backups; Auth users in DB backups, Storage objects not. Plan unverified (no management token/dashboard). Written in `docs/deployment-readiness-8.4.md`. | Owner confirms plan/backups; consider Pro/PITR. |
| 8.4.3 | 8.4 | Supabase backup/restore procedure | Complete (procedure) | `docs/database-backup-restore.md`: session-pooler `pg_dump` schema/data/auth + `pg_dumpall --roles-only`, checksums, disposable restore, re-apply grants/Auth config. | Hosted/disposable-project restore drill needs approval. |
| 8.4.4 | 8.4 | `DATA_DIR` schedule and automation | partial | AES-256-GCM backup + restore tools; daily/pre-change schedule, retention and key rules documented in `docs/backup-restore.md`. No cron or offsite upload exists. | Approve R2 bucket/scoped token and scheduled job. |
| 8.4.5 | 8.4 | Offsite provider evaluation | Complete (recommendation) | Compared R2, B2 and S3; recommended private R2 Standard bucket: 10 GB free, $0.015/GB-month, free egress; estimated $0 at ~3 GB, ~$0.30 at 30 GB. | Owner creates account/bucket; no upload yet. |
| 8.4.6 | 8.4 | Authenticated backup encryption | Complete | AES-256-GCM + PBKDF2-SHA256 600k, random salt/IV, 16-byte tag; checksum in Node. `npm run backup:test` 47/47 includes wrong passphrase, tamper, truncated archive, relocation, non-empty target and failure cleanup. | Rotate/re-encrypt old CBC archives when convenient. |
| 8.4.7 | 8.4 | Restore rehearsal | partial | Local `DATA_DIR` backup→checksum→restore→content/mode/original-untouched passed; wrong key/tamper/checksum mismatch/non-empty target/failure paths tested. Supabase local restore evidence is from 5 Nov 2026; no hosted restore today. | Run a fresh disposable Supabase restore with approval. |
| 8.4.8 | 8.4 | Disaster recovery plan | Complete (plan) | `docs/disaster-recovery.md` covers Render failure, disk loss, Supabase corruption, account deletion, key loss, host migration with detection/containment/recovery/validation/downtime/data-loss/credentials. | Rehearse each hosted scenario before claiming it. |
| 8.4.9 | 8.4 | Recovery objectives | Complete (proposal) | Proposed: Supabase 24 h RPO / 2–4 h RTO; disk 24 h / 1 h; browser vault user-defined; explicitly **not achieved**. Costs/changes documented. | Approve targets/budget. |
| 8.4.10 | 8.4 | Journal/vault recovery | partial (superseded locally by 8.5) | Stage 8.5 adds encrypted sync, migration and export hooks behind the new Settings panel; server backups can now cover ciphertext once deployed. No hosted migration, deployment or real-device restore has run, so journal DR is still not proven. | Complete Stage 8.5.11 before promising journal recovery. |
| 8.4.11 | 8.4 | Verification and commit | Complete | Full local suites/build/lint plus YAML and diff checks; commit `PB&J Stage 8.4: data protection and disaster recovery`. | None. |

**Stage 8.4 acceptance gap:** local backup/restore is hardened and tested, but hosted Supabase
backups, offsite copies, the Supabase restore drill and journal protection are not verified. Treat
the proposed RPO/RTO as targets, not achieved guarantees.

### Stage 8.5 — Secure personal-data synchronisation (17 Nov 2026)

| ID | Stage | Task | Status | Evidence | Next action |
| --- | --- | --- | --- | --- | --- |
| 8.5.1 | 8.5 | Authenticated record encryption | Complete (local) | `src/sync/crypto.ts`: AES-256-GCM, 12-byte random nonce, 16-byte tag, versioned envelope, AAD bound to owner/collection/record/key version; rejects tamper, wrong key, moved record, bad nonce and truncation. Crypto suite 38/38 covers recovery-key entropy, normalisation, invalid chars, truncation, wrong key and independent passphrase route. | Independent review; no plaintext logging. |
| 8.5.2 | 8.5 | Per-user DEK and recovery model | Complete (local, approval pending) | Random DEK, mandatory recovery-key wrap (`PBJ1-…` with checksum), optional PBKDF2-SHA256 600k passphrase wrap, device metadata; account password not reused. Key is non-extractable in app code and never persisted. | Owner approves recovery-key-first model and unrecoverable-on-key-loss behaviour. |
| 8.5.3 | 8.5 | Versioned records, tombstones, offline queue, conflicts | Complete (local) | `src/sync/engine.ts`: optimistic `baseRevision`, revision bumps, tombstone deletes, stable operation ids, offline queue, retry, conflict preservation with explicit local/remote resolution. Engine suite 31/31. | Live two-device conflict test after migration. |
| 8.5.4 | 8.5 | Encrypted local cache | Complete (not browser-tested) | `src/sync/idb.ts` stores ciphertext state/queue in IndexedDB; no key material; lock clears DEK memory only; deletion clears the cache. | Browser reload/lock/delete test in preview. |
| 8.5.5 | 8.5 | Sync transport and ownership | Implemented, unverified | `server/sync.ts` pull/push/keyring routes; session-derived owner; body `user_id` rejected; user-token Supabase calls keep RLS authoritative; batch/size limits; operation ledger for idempotency. Protocol suite 17/17. | Run against disposable Supabase with two accounts and signed-out/foreign-origin checks. |
| 8.5.6 | 8.5 | Database migration and rollback | Prepared, not applied | `supabase/migrations/20261117000100_personal_data_sync.sql` adds `vault_key_wraps`, `vault_devices`, `vault_sync_operations` with RLS/grants; matching down file. `vault_records` unchanged. | Owner approval, disposable rehearsal, then hosted apply. |
| 8.5.7 | 8.5 | Legacy local-data migration | Complete (local) | Deterministic per-item ids, one record for id-less collections, malformed/duplicate reporting, resume set, encrypt/upload/verify report; original localStorage untouched. Migration suite 25/25. | Migrate a real copy in preview and verify on a second device. |
| 8.5.8 | 8.5 | Sync status/settings UI | partial | Settings → Encrypted sync: setup, one-time recovery key, unlock, sync now, migrate, rotate/resume, conflict resolution, status/errors. Rendered in a disposable legacy local account; status correctly showed `unavailable`. Lock/sign-in returned to the app. | Exercise setup/migration/rotation/conflict states against a Supabase-backed preview. |
| 8.5.9 | 8.5 | Export and deletion | partial | Existing account export adds decrypted `decryptedPersonalData` only after local unlock; deletion clears encrypted sync cache after server success. | Verify export file and deletion cascade in preview. |
| 8.5.10 | 8.5 | Documentation and verification | Complete (local) | `docs/personal-data-architecture.md`, `encryption-and-key-management.md`, `data-sync.md`, `local-data-migration.md`, `deployment-readiness-8.5.md`, `stage-8.5-verification-report.md`. Local lint and five sync suites (129 checks) pass; security suite 58/58; production build run before commit. | None for local scope. |
| 8.5.11 | 8.5 | Hosted deployment and real-data migration | blocked | Requires owner approval, hosted migration, preview deployment and two-account browser verification. Not performed. | Approve and execute `docs/deployment-readiness-8.5.md`. |

**Stage 8.5 acceptance gap:** encryption, sync logic, recovery-key handling, rotation, migration
planning and the transport code are implemented and covered by 129 local checks, but the migration,
routes, UI and cross-device behaviour have not been exercised against a live database. Recovery-key
replacement and cryptographic device revocation are not implemented. Keep the feature out of
production claims until Stage 8.5.11 passes.

### Stage 8.6 — Disposable Supabase test environment preparation (17 Nov 2026)

| ID | Stage | Task | Status | Evidence | Next action |
| --- | --- | --- | --- | --- | --- |
| 8.6.1 | 8.6 | Separate disposable target configuration | Complete (local prep) | `.env.stage86-test.example` plus `scripts/stage86/target.ts`: explicit file only, inherited Supabase/app values cleared, production-ref and non-loopback-origin refusal, `.stage86/` data confinement, exact URL confirmation. `stage86:target:test` 8/8. | Owner creates the separate project and fills `.env.stage86-test`; no credentials are in the repository. |
| 8.6.2 | 8.6 | Migration review and replay | Complete (local review) | Ordering audit 92/92 at review time (14 files; the 15-file chain now replays 31/31 in `stage86:migrations:test`); embedded PostgreSQL replay 27/27; privilege-hardening replay 69/69 with Supabase's default ACL simulated; runner rehearsal 50/50 (per-file transactions, stop-on-error, resume, group verification, group-13/14 boundary under the platform default ACL). Existing `security:test` 58/58. | Apply only to the approved disposable project; do not apply to production. |
| 8.6.3 | 8.6 | End-to-end test procedures | Complete — every scenario executed 18–19 Nov 2026: account isolation, second-device recovery, browser lock path, offline queue, simultaneous-edit conflicts, key rotation, stale device, account export, device revocation and account deletion PASS; the two carried environmental items are classified below (not 8.6 criteria) | Temporary gitignored harnesses (`.stage86/e2e-isolation.ts`, `.stage86/sync-setup.ts`, `.stage86/sync-verify.ts`, `.stage86/sync-conflicts.ts`) drove the real app routes on `127.0.0.1:3200` and the real `src/sync/*` modules against `PBJ-Stage86-Test` (ref `bzexlprowonjnlofbetm`) only. Guardrails first: `stage86:check -- --db` PASS, target guard 8/8 including the production-ref refusal, 14/14 migrations recorded, `Pending: 0`. **18 Nov — isolation and second-device recovery: 42 PASS, 0 FAIL, 2 BLOCKED, 1 NOT TESTED** (signed-out pull/push/keyring 401 and foreign-origin 403; independent keys proved functionally, not by inspection; ciphertext-only rows; Account B sees 0 rows and cannot read, update, delete or insert Account A's records, key wraps, devices, ledger or profile — cross-owner insert `42501`; a second device unlocks the same DEK from the recovery wrap and decrypts the existing record; wrong and foreign recovery keys fail closed; logout revokes `/api/auth/me`, pull and push). **19 Nov — browser lock path in real Chromium** (real IndexedDB, localStorage, non-extractable DEK, the previously NOT TESTED 5.9): `PersonalSyncService.setup()` → `ready` and a synthetic record decrypts; `lock()` drops every reachable `CryptoKey` from 1 to 0, `exportDecrypted()` and `syncNow()` reject, the cached ciphertext survives unchanged, and re-unlocking with the recovery key decrypts that same envelope again. **Offline:** a queued edit stays dirty at base revision 1 with no network attempt, a retry keeps the same operation id, reconnect uploads revision 2 with local and remote envelopes identical, and replaying that operation id through the real push route is accepted at revision 2 with one row and one ledger entry (no duplicate record or operation). A page reload kept the IndexedDB queue and uploaded it as revision 3; logout returned 401 on `/api/auth/me` and pull, dropped the keys, preserved the queue, and re-login left sync refused while locked with the queue intact. **Conflicts — two independent device contexts on the real engine, HTTP adapter and routes: 16/16 PASS**: a stale edit is detected as a conflict instead of overwriting, both versions decrypt to their own markers, the server keeps the first device's revision 2, an unrelated record is untouched, local resolution writes revision 3 and both devices converge, the resolution survives reload and re-login, remote resolution discards the local edit without a write, Account B sees 0 records and 0 conflicts and cannot resolve, its own push is accepted while the owner's rows stay unchanged, the offline queue uploads once after re-login, and a transport failure surfaces as `error` with the edit still queued and the retry uploading once. **Server verification 8/8**: one record row, three ledger rows at revisions 1, 2, 3, an AES-GCM envelope with no plaintext marker, deletion through `DELETE /api/auth/account` 200, zero residual rows and users, temporary fixture removed. No application defect was found, so no code, test assertion or security check was changed. BLOCKED — normal registration still fails before mail delivery (the app returned 401 `link_invalid_or_expired`), so the accounts remained sanctioned controlled setup; this run additionally completed verification through the real `GET /api/auth/callback` route with an admin-generated signup token, so the callback path is exercised while mail delivery is not. No hosted auth, SMTP, autoconfirm or migration setting was changed and no production project was contacted. Local checks: `npm run lint`, `npm run sync:test`, `npm run build`, `stage86:check -- --db`, `stage86:target:test` 8/8.  **19 Nov — key rotation and stale device (real browser plus an independent device on the real routes):** rotation through the real `PersonalSyncService.rotateDataKey` created key version 2 from the recovery key (`converted 2, failures 0, remaining 0`); every record moved to v2 at the next revision with content preserved; the v1 recovery wrap and the v1 passphrase wrap were retained beside the new v2 wrap; the two DEKs were proved functionally different; a record created afterwards landed as v2 at revision 1; and a valid-format foreign recovery key was refused with no version or wrap created. Two stale device contexts holding only the version-1 key: one could not overwrite the rotated record (conflict, server stayed at revision 2) and could not decrypt the v2 ciphertext; its deliberate resolve-and-write under v1 was accepted as revision 3 readable only by the old key (the documented limitation); the observer device read its own v1 record but not the rotated one. A recovery-key resume pass then found the mixed version and converted it to v2 (`converted 1, skipped 2`, no version 3, wraps unchanged, revision 4) with content preserved. A fresh device unlocked both versions with the same recovery key, decrypted all three records and was rejected when using the v1 key on a rotated record; 7 unique ledger operations; deletion through the app route left no rows. **Defect found and fixed:** `PersonalSyncService.installKeys` installed the unlocked keys before its obsolete-version guard threw, so a device holding only a pre-rotation passphrase ended with status `locked` but `isUnlocked() === true` and a version-1 DEK in memory — enough for `exportDecrypted` to silently omit v2 records and for new edits to be encrypted under the obsolete key; a failed attempt on an already-unlocked device also demoted it to `locked` while it still held the newest key. The guard now runs before installation and only locks a device that is not already on the newest version. Regression coverage `tests/sync-service.test.ts` (11 checks; 4 fail on the previous code) is wired into `npm run sync:test`; re-tested live, the stale passphrase is refused with zero keys installed, `isUnlocked()` false and status `locked`, and the recovery key still restores all three records.  **19 Nov — account export (real browser and real routes on the disposable project): 21 browser checks and 10 server checks PASS, 0 FAIL.** A synthetic account signed in through `POST /api/auth/login`, a local vault was created through `createAccount`/`signIn`, and every one of the 27 `STORAGE_KEYS` collections was filled through `storage.add` (29 records with distinctive markers), together with the three plaintext preference keys, profile `age_band`/`settings` and 1,200 synthetic `vault_records` ciphertext rows. The real `collectAccountExport` produced a 537 KB document in which every collection was present with its exact count, every exported collection matched `storage.getAll` field for field, the three journal entries kept their ids, titles, bodies, moods and timestamps, tasks/routines/meals/workouts/passwords/mood/cycle/budget/transactions/hydration/health/AI records were present, the profile fields and custom mood/factor labels were present, a deliberately emptied collection appeared as `[]` with count 0, all 1,200 ciphertext rows were present, and the manifest declared the export complete. Locked vault: `localData.included=false` with a reason, `complete=false`, one warning, no journal plaintext, ciphertext and preferences still present. Unlocked encrypted sync: 2 records decrypted into `decryptedPersonalData` (including a goal written after unlock) with no recovery key or data key in the file. Secret checks: the account password, vault `salt`/`check`, `serene.accounts.v1`/`serene.session.v1`/`serene.vault.v1` strings, recovery key, DEK and service-role key are absent; the user's own password-list entry remains, as their data. Exporting after sign-out failed with an error instead of producing a file. **Two defects found and fixed.** (1) `supabaseAccountExport` read every list with one unpaged PostgREST request, so the 1,200-row account exported exactly 1,000 rows with no error — a silent truncation that still reported success. `selectAll` now pages 500 rows at a time with a deterministic total order and a 200,000-row backstop that fails with `export_too_large` rather than pretending completeness; the regression test in `tests/auth-supabase.test.ts` seeds 1,200 rows against a mock that enforces the 1,000-row cap and asserts 3 paged requests returning 1,200 rows (76/76 PASS). (2) The client export omitted the whole browser vault (journal, tasks, mood, health, cycle, budget, meals, assistant), included sync records only when sync happened to be unlocked, and swallowed `exportDecrypted` failures with `catch { return raw; }`, so a failed decryption still told the user “Your account data was downloaded.” Assembly now lives in `src/lib/export.ts` — a pure `buildAccountExport` plus `collectAccountExport`, used by `AuthProvider.exportData` — covered by `tests/account-export.test.ts` (25 checks, `npm run export:test`): server-derived fields are scrubbed of credential names, the vault exports under `localData` (`pbj-local-data-v1`) with counts, preferences under `pbj-preferences-v1`, sync under `pbj-synced-records-v1`, and a `pbj-export-manifest-v1` section carries `complete`/`warnings`; Settings now shows “Downloaded, but incomplete: …” and revokes the blob URL only after the download has started. The export also now includes `profiles.age_band` and `profiles.settings`, which the select previously dropped (`legacy_user_id` is deliberately still excluded). **Import:** no import or restore feature exists — no route, no UI, no file reader, and `migrateLocalData` only uploads this browser's vault to sync — so none was invented; exports are one-way and the roadmap implication is recorded in `docs/data-inventory.md`. Cleanup: `DELETE /api/auth/account` 200, zero residual rows across profiles/wallets/subscriptions/vault_records/vault_key_wraps/vault_devices/vault_sync_operations, auth user absent, fixture deleted. Checks: `npm run export:test` 25/25, `npm run auth:supabase:test` 76/76, `npm run sync:test`, `npm run lint`, `npm run build`, `stage86:check -- --db`. No production project was contacted.  **19 Nov — device revocation (real browser contexts and real routes).** The audit found no revocation at all: no route and no `revoked_at`, pull/push authorised only on the session, and `enrolDevice()` republished the keyring on every unlock, so deleting a `vault_devices` row was undone by the device itself. Migration 15 (`20261119000100_device_revocation`) adds a nullable `vault_devices.revoked_at` and a partial active-device index with no grant or policy change, and was applied once to the disposable project through the guarded runner (`Applied 1, skipped 14`, history rows 15, `Pending: 0`); the rollback drops only the column and index. Every `/api/sync` request now names its device in `x-pbj-device-id`; pull and push require a non-revoked enrolment; the keyring read is allowed before enrolment but not after revocation; the keyring publish refuses a revoked device and cannot clear the revocation because it only writes label, key version and last-seen time; `POST /api/sync/devices/:id/revoke` marks the device and never deletes records, key wraps or other devices; the keyring publish rejects `user_id` in a body and a device/body mismatch; the account can list its devices with revocation time; Settings shows the device list with a Revoke action; the client gained a `revoked` lifecycle and its unlock/setup paths say the device was revoked instead of reporting a missing passphrase. Live run: two synthetic accounts and two independent browser contexts (second incognito, real IndexedDB and real keyring). A1 set up sync and wrote 4 records (journal ×2, task, goal); A2 unlocked from a passphrase wrap and pulled and decrypted all 4; A2 queued an offline edit (push transport failure) leaving 2 dirty records; A1 revoked A2 (`200`), a repeated revocation returned `200 alreadyRevoked` with the original time; A2 then received `403 device_revoked` on pull, push, keyring read and keyring publish (including a payload attempting `revoked_at: null`), kept both queued writes and could still decrypt and read its local journal, and a reload preserved the queue and the `revoked` state while remaining refused. A1 kept syncing with 4 records and 0 dirty; rotation to key version 2 converted all 4 records and synced, and A2 was still refused afterwards with `403`. Account B could not revoke A's device (`404`), A could not revoke B's (`404`), B enrolled its own device and pulled 0 records. Server verification: both device rows remain (1 active, 1 revoked), `vault_records=4`, `vault_key_wraps=3`, `vault_sync_operations=8`, so revocation deleted nothing; both accounts were deleted through `DELETE /api/auth/account` (`200`) with zero residual rows and users and the fixture removed. **Guarantee:** a revoked device id cannot pull, push or enrol again even with a valid account session. **Not guaranteed, and not claimed:** it still holds every ciphertext record and key it already downloaded, it can enrol under a *new* device id if it holds the recovery key, and recovery-key replacement is not implemented, so no cryptographic cutoff is claimed; rotation alone does not revoke because it re-wraps under the same recovery key. This is recorded in `docs/encryption-and-key-management.md` and the scenario 14 row. **Observation, not a revocation defect and not fixed here:** rapid consecutive local writes during an in-flight sync can miss the sync queue until that collection is written again; the app's local data itself is intact. Checks: `npm run auth:supabase:test` 102/102 (26 new device/authorisation checks), `stage86:migrations:test` 31/31 (4 new), `stage86:hardening:test` 70/70, `stage86:runner:test` 50/50, `npm run sync:test` 11/11, `export:test` 25/25, `lint`, `build`, `stage86:check -- --db`, `stage86:migrate:plan` pending 0. **Safeguard incident, disclosed:** running `npm run security:rls-catalog` as the audit loaded `.env` (production values), so that one command checked the **production** catalog instead of the disposable project — `Project: hiigecnrtnvhtfkkoqln`, a read-only session (`transaction_read_only=on`), no writes, no schema or setting change, and it is why that run reported the wrong 20 tables. Production should not have been contacted; the harness was at fault. Fixed with `npm run stage86:rls` (`scripts/stage86/rls-audit.ts`), which loads and validates the disposable target first, refuses a production or non-disposable connection, then runs the same read-only audit: 23 tables, 24 policies, 0 failed checks, with the known `supabase_admin` default-ACL item still reported BLOCKED. All other checks in this run used the disposable project only. **19 Nov — account deletion (real app route on the disposable project): PASS.** Audit first: no read-back after GoTrue answered, user-keyed spend counters with no foreign key were left behind, and the client's local cleanup could fail after the server had already deleted the account and then claim the deletion failed. Fixed in `server/supabaseAuth.ts`, `server/auth.ts`, `src/components/AuthProvider.tsx`, `src/lib/account.ts`, `src/sync/service.ts`, `src/pages/Settings.tsx` and `src/components/Onboarding.tsx` (no migration): the route verifies the profile and counters after deletion, cleans residual rows, revokes sessions even when rows remain (`503 account_deletion_incomplete`), returns `verified: false` rather than a bare success when it cannot read back, and leaves everything intact on a GoTrue failure; the client clears the server-id welcome marker and its own pending email, drops the sync engine's in-memory keys/wraps, always signs out and shows a one-time confirmation. Live run: A had 8 encrypted collections (journal, tasks, mood, meals, budget, cycle, health, assistant) uploaded from device 1 and pulled by a second independent origin, plus 2 offline edits queued there; server rows were seeded in every user-owned table. Typed confirmation, cancel, lowercase and a one-shot transport failure all left the account, session and 9 local vault keys intact; the retry deleted the account with the success notice, 401 on `/api/auth/me`, an empty account list, zero vault keys, no session key, no onboarding/pending-email keys and an empty IndexedDB cache. Database: zero rows for A across profiles, wallets, subscriptions, credit requests/transactions, billing aliases, legacy imports, AI usage events/daily, spend reservations/rejections, vault records/wraps/devices/operations, revenuecat references and user-scoped counters; auth record gone; audit rows retained with every reference redacted and a tombstone written; B's profile, wallet, subscription and auth record unchanged. The second device was refused on `/api/auth/me`, pull and re-enrol (401) and could not sign in, but kept its ciphertext and queue (documented limit). Cleanup: both synthetic accounts deleted through the same route, ending at **0 auth users and 0 rows in every public table**. Tests: `accounts:deletion:test` 38/38 (every user-owned table seeded, cascade atomicity via an injected failing trigger, retry, counters, audit immutability) and `auth:supabase:test` 120/120 (signed-out 401, body-id ignored, 500 → retry, incomplete → 503 + revoked session, verified flag, counters, re-delete). NOT TESTED and recorded as such: closing the tab mid-request (a lost response is covered instead), and an actually expired Supabase token (a revoked/deleted session covers the 401 path). | Review the two BLOCKED environmental items (provider-blocked registration, `supabase_admin` default ACL) before marking Stage 8.6 complete. |
| 8.6.4 | 8.6 | Hosted disposable verification | Complete — migrations 1–15 applied and verified; all 8.6.3 scenarios executed; carried items classified | 18 Nov 2026 on `PBJ-Stage86-Test` (ref `bzexlprowonjnlofbetm`, PostgreSQL 17.12), with the guarded runner only: migrations 1–14 applied once in order, 14 history rows recorded through the Supabase CLI (`20261103000100` … `20261118000100`), stop-on-error, no hand-written history. Post-application checks: 22/22 verification PASS; `migration list` 14/14 matched; `db push --dry-run` → “Remote database is up to date.”; `security:rls-catalog` → 23 tables, 24 policies, **0 failed checks** (no anon table grants or executable functions, only `is_admin()` executable by `authenticated`, no authenticated write grant outside the five own-row tables, ledger append-only, no TRUNCATE). The audit allowlist was corrected to match migration 13's authenticated grants on `vault_key_wraps`/`vault_devices`/`vault_sync_operations`; the write assertion itself is unchanged. Remaining known limitation, reported as BLOCKED and not suppressed: the platform role `supabase_admin` default ACL still grants API-role EXECUTE, and `postgres` is not a member so migration 14 cannot alter it — harmless today because no public relation or function is owned by any role other than `postgres`. No production connection, no account test, no hosted setting changed. | 19 Nov 2026: the deletion scenario completed the scenario list, and the disposable project was left with 0 auth users and 0 public rows. **Final blocker assessment (19 Nov 2026, read-only):** (1) normal registration is a Section 3 authentication-journey requirement, not an 8.6 scenario. Its true causes are a tested-data domain GoTrue rejects (`400 email_address_invalid`, previously misreported by the app as an expired link — fixed) and the project's exhausted default mail quota (`429 over_email_send_rate_limit`); completing it needs owner SMTP plus a readable mailbox, so 3.6/8.7 stay blocked and 8.6 is unaffected. (2) The `supabase_admin` default ACL is latent: all 23 tables, 59 indexes and 34 functions in `public` are owned by `postgres`, no anon-executable function exists, authenticated executes only `is_admin()`, and the migration role cannot alter the platform default. The audit now also fails if any public object is owned by another role (PASS), so inheritance would be detected. This is a documented platform limitation, not an application vulnerability. With every 8.6.1–8.6.4 criterion met and the remaining items either out of scope or inert, Stage 8.6 is complete; Section 2 as a whole is not (2.2, 2.3, 2.6–2.11 remain open). | Owner action outside 8.6: configure Resend SMTP (3.4) and verify one real signup; optionally ask Supabase support to revoke the `supabase_admin` public defaults. |

## 17. Maintenance rules for this tracker

1. Change a status only when new runtime evidence or a passing behavioural test supports it.
2. Add the date, command and observed result to the evidence column; do not use “code exists” as acceptance.
3. Keep **blocked** for external prerequisites or unresolved product decisions, not for work that is merely unfinished.
4. When a task is split, keep the original ID and add a suffix (`2.7a`, `2.7b`) rather than renumbering history.
5. Re-run the configuration probes and the three failing suites whenever auth, credits or AI activation changes.
6. Do not mark Stage 2 complete while two wallet representations, legacy auth or unproven hosted RLS remain.
