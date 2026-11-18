# Security verification — 10 November 2026

Scope: hosted Supabase project `hiigecnrtnvhtfkkoqln`, the running Express app on
`http://localhost:3000`, and the administrator surface under `/api/ai/admin`.
Nothing here is inferred from policy files alone: every claim below was produced by a
run against the hosted database or the running server.

## Repeatable commands

| Command | What it proves |
|---|---|
| `npm run security:rls-catalog` | Reads `pg_class`, `pg_policies`, table and routine privileges; compares them with the migrations. Exits non-zero on a mismatch. |
| `npm run accounts:rls` | Two real accounts: own/cross reads, write denials, RPC denials, admin refusal, vault ownership, anon denial. |
| `npx tsx scripts/verify-admin-access.ts` | Positive admin access. With `TEST_ADMIN_EMAIL` it uses the `admin_users` path; otherwise the break-glass credential. |
| `npx tsx scripts/verify-admin-mutations.ts` | Authorised adjustment + idempotency + invalid rejection + audit, on disposable accounts only. |
| `npm run accounts:verify` | Registration and provisioning for a new Supabase account. |
| `npm run accounts:deletion:test` | Disposable accounts: delete through the GoTrue cascade, audit rows preserved and redacted, cleanup complete (local replay only). |
| `npm run admin:provision` | Dry run by default; promotes an existing confirmed account, refuses fixture addresses, prints no secrets. |
| `npm run admin:endpoints` | Administrator read routes plus authorization on mutating routes; anonymous 401, ordinary user 403. |
| `npm run supabase:test` / `npm run security:test` | Local migration replay and the RLS/admin suites. |

`security:rls-catalog` uses `SUPABASE_DB_URL` when present. If it is absent it tries the
session pooler for the project ref using `SUPABASE_DB_PASSWORD`, then runs
`BEGIN TRANSACTION READ ONLY` and verifies `transaction_read_only=on`. The direct host
`db.<ref>.supabase.co` does not resolve on this network (IPv6-only), which is why the pooler
is used. No credential or connection string is printed. For a least-privilege setup, create
`rls_auditor` with `select` on `public` and `default_transaction_read_only=on`, and point
`SUPABASE_DB_URL` at it.

## RLS catalog

- 20/20 public tables have `relrowsecurity = true`; `relforcerowsecurity = false` on all
  (the service role is the owning server identity and must bypass RLS).
- 14 policies exist and match the 14 declared in migrations exactly: none missing, none
  undeclared.
- 12/12 own-row policies bind to `auth.uid()` in USING and, where applicable, WITH CHECK.
- Non-SELECT policies are owner-bound: `profiles_update_own`, `vault_records_insert_own`,
  `vault_records_update_own`, `vault_records_delete_own`.
- `anon` holds zero table privileges. `authenticated` holds no INSERT/UPDATE/DELETE on any
  financial table; row writes are limited to `vault_records` plus column-level
  `UPDATE (display_name, age_band, settings, updated_at)` on `profiles`.
- 10 sensitive routines are not executable by `anon`, `authenticated` or `PUBLIC`;
  `is_admin()` remains executable by signed-in users.

No table that should have RLS is missing it, and no user-owned table lacks a policy.

## Two-account verification

Accounts: A `thalioldmeadow@gmail.com` (`015abf3d…`), B `thalioldmeadow@outlook.com`
(`025eba54…`). Sessions were minted by exchanging a magic-link token (no passwords read,
no email sent). Result: **39 checks, 0 failed, 0 blocked, 20/20 table probes passing**.

Covered: own/cross profile and wallet reads, unfiltered selects returning only self,
profile and wallet write denials, credit RPC denials, subscription read/plan-change
denials, webhook rejection, admin API 401/403, admin membership denial, `is_admin()`
false, audit-table denial, vault own-write plus foreign-insert rejection (a genuine RLS
policy violation), and no service-role token in served bundles.

## Administrator access

| Path | Result | Evidence |
|---|---|---|
| Break-glass (`AI_ADMIN_TOKEN`) | PASS | 6/6 read-only endpoints 200; anonymous 401. |
| `admin_users` (Supabase session) | PASS | Temporary admin created server-side: profile present, admin row present, `isSupabaseAdmin()` true, 6/6 read-only endpoints 200. |
| Ordinary users while an admin exists | PASS | 403 `administrator_required` on admin endpoints; credit adjustment refused. |
| Cleanup | PASS | Temporary admin deleted; `admin_users` back to 0 rows. |

### Permanent administrator (active since 14 Nov 2026)

`admin_users` contains exactly one row: `thalioldmeadow@gmail.com` (`015abf3d…`), promoted with
`npm run admin:provision -- --apply` using the service role. The second real account
(`thalioldmeadow@outlook.com`) is deliberately left ordinary for security testing. Hosted
verification on 14 Nov 2026: `npm run admin:endpoints --mutations` — 19/19 routes PASS (7 read
endpoints 200, 2 safe mutation probes, 10 invalid-body probes returning 400 validation codes,
anonymous 401 and ordinary 403 everywhere); `accounts:rls` 40 checks, 0 failed, 0 blocked. The
break-glass token is still configured and is retired only after the operator asks. Process and
guarantees: `docs/administrator-provisioning.md`.

## Administrator mutation (disposable data)

`scripts/verify-admin-mutations.ts` creates (or reuses) a disposable administrator and a
disposable target account, adjusts only that target, then removes the administrator
privilege. It snapshots every other wallet and requires them unchanged. **11 checks, 0
failed:** authorised adjustment 100→125 with a matching `credit_transactions` row,
idempotent replay (`duplicate=true`, balance unchanged), audit row written
(`credits.adjust`), five invalid attempts rejected (`bad_adjustment_amount`,
`adjustment_reason_required`, `bad_user_id`, `wallet_not_found`), ordinary users refused
with 403 on both the mutation and the detail read, administrator detail read 200, and 7
non-disposable wallets unchanged.

**Cleanup limitation (new finding).** Deleting a fixture account fails with
`Database error deleting user` when that account is referenced by `admin_audit_log`.
Those foreign keys are `ON DELETE SET NULL`, so deleting the profile performs an UPDATE on
`admin_audit_log`, which the append-only trigger `prevent_admin_audit_mutation` rejects.
The harness therefore removes the `admin_users` row (no administrative privilege remains)
but reports the account deletion as retained rather than claiming success. Two
`pbj.*.mutation.*@example.com` fixture accounts remain as a result.

This also blocks real account deletion: any user who has ever been the actor or target of
an admin audit row cannot be deleted through Supabase Auth. Fix before shipping
self-service deletion (tracker 3.13): allow the trigger to accept a system-driven
NULL-ing of `admin_user_id`/`target_user_id` while still rejecting any other UPDATE or
DELETE, or store those references without a cascading FK and anonymise them explicitly.

## Migration status

| Migration | State |
|---|---|
| `20261103000100` … `20261104000500` (9 files) | Applied to hosted; catalog matches. |
| `20261110000100_revoke_unnecessary_privileges.sql` | **Applied 10 Nov 2026.** Revoked TRUNCATE/REFERENCES/TRIGGER from `authenticated` and `anon` on all public tables and in the `postgres` default ACL; the catalog now reports PASS for all three. |
| `supabase/rollback/20261110000100_…down.sql` | Restores those three privileges to `authenticated` only; `anon` stays at none. |
| `20261110000200_audit_log_account_deletion.sql` | **Applied 10 Nov 2026.** Narrows the append-only rule to a one-way redaction of account references and adds a `BEFORE DELETE` trigger on `profiles` that redacts them and records an `account.deleted` system row. |
| `supabase/rollback/20261110000200_…down.sql` | Drops the trigger and function and restores the absolute append-only rule. Redactions already performed are not reversible. |
| `20261110000300_revoke_maintain.sql` | **Applied 14 Nov 2026.** Revoked PostgreSQL 17's MAINTAIN from `authenticated` (18 → 0 tables) and `anon`, and from the `postgres` default ACL (`anon`/`authenticated` entries removed; `service_role` retained). |
| `supabase/rollback/20261110000300_…down.sql` | Restores MAINTAIN for `authenticated` on existing tables and for both roles in the `postgres` default ACL; `anon` table grants stay at none. Rehearsed 16/16 and still available. |

Local replay (`npm run supabase:test`, `npm run security:test`) passes with the migration in
the set. It was applied to the hosted project on 10 November 2026 with:

```bash
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
  -f supabase/migrations/20261110000100_revoke_unnecessary_privileges.sql
```

Nothing in the app depends on these privileges: end users never create foreign keys or
triggers, and PostgREST exposes no TRUNCATE. Re-run `security:rls-catalog` afterwards; the
"Authenticated role holds no TRUNCATE privilege" check must flip to PASS.

## Break-glass credential (`AI_ADMIN_TOKEN`) — retired 14 Nov 2026

**Retired.** The variable was removed from `.env`, `.env.example`, `server/ai/overrides.ts`,
`server/security/adminAuth.ts` and the dashboard UI; the `x-admin-token` header and the
`sessionStorage` token plumbing are gone. Hosted verification after removal: the old token returns
`401 invalid_admin_credentials` as a bearer and is ignored as a header, anonymous is `401`, the
ordinary Outlook account is `403 administrator_required`, and the Gmail administrator still gets
`200`. The sections below are the historical record of why the credential existed.

**Where it is used**

| Location | Role |
|---|---|
| `server/ai/overrides.ts` (`adminConfigured`, `adminTokenMatches`) | Reads the env value; compares SHA-256 digests in constant time. |
| `server/security/adminAuth.ts` | Accepts `Authorization: Bearer <token>` or `x-admin-token`; checks break-glass **before** the Supabase JWT path; records a 16-hex SHA-256 fingerprint as the audit actor, never the token. |
| `src/pages/AdminAi.tsx` | Operator pastes the token; it is kept in `sessionStorage` for the tab, never in localStorage or the vault. |
| `.env.example`, `supabase/README.md`, `docs/ai-privacy-and-compliance.md` | Documentation of the temporary path. |
| Tests | Set it as a fixture to exercise the middleware. |

**Protection today:** server-only environment value, never returned by any endpoint or
embedded in a bundle; constant-time comparison; not logged; audit stores a fingerprint only.
**Weaknesses:** a single long-lived shared secret with full admin authority, no expiry, no
per-person attribution, and no rotation history.

**Retirement plan (completed 14 Nov 2026)**

1. **Done 14 Nov 2026:** the permanent administrator was provisioned with
   `npm run admin:provision -- --apply --email thalioldmeadow@gmail.com` and signs in normally.
2. Verify the `admin_users` path: `TEST_ADMIN_EMAIL=<admin> npx tsx scripts/verify-admin-access.ts`
   → 6/6 endpoints 200, and an ordinary account still gets 403.
3. Remove `AI_ADMIN_TOKEN` from `.env` and from the host's secret store, then restart.
4. Verify break-glass is rejected (`Authorization: Bearer <old value>` → 401
   `invalid_admin_credentials`) while the administrator path still returns 200.
5. Remove the operator-token UI from `AdminAi.tsx`, then delete `adminConfigured` /
   `adminTokenMatches` and their tests in a follow-up release.
6. Keep a documented emergency procedure: temporarily re-set the variable, use it, remove
   it again, and review `admin_audit_log` for `break_glass:` actors.

Steps 1–6 are complete: the token was removed on 14 Nov 2026 after the administrator path passed
all 19 admin routes, and the old credential is rejected.

## Outstanding findings and limits

- TRUNCATE/REFERENCES/TRIGGER were revoked on 10 Nov 2026; the hosted catalog reports no grant
  for `authenticated` or `anon`.
- **Account deletion is fixed and verified on the hosted project.** Migration 11 was applied on
10 November 2026; a disposable account referenced by a real system audit row was deleted
successfully, its profile/wallet disappeared, the audit row survived with references redacted,
and an `account.deleted` tombstone was written. All seven disposable fixtures (2 mutation, 3 audit, 2 trigger)
were then deleted on 14 Nov 2026: 9 → 2 accounts, 8 `account.deleted` tombstones, every reference
redacted, and only the two real accounts remain. See `docs/account-deletion.md`.
- **`MAINTAIN` was revoked on 14 Nov 2026.** Migration 12 (`20261110000300_revoke_maintain.sql`)
  removed it from `authenticated` (18 → 0 tables) and `anon` and from the `postgres` default ACL;
  `service_role` keeps its maintenance rights. Verified hosted: `maintain_authenticated_tables=0`,
  `maintain_anon_tables=0`, no MAINTAIN in the `postgres` default ACL, and `SELECT` (10 tables),
  `INSERT` (1), `service_role` TRUNCATE (19) and every row count unchanged. The `supabase_admin`   default ACL cannot be changed by `postgres` (it is not a member), so a table created by that role
  would still inherit the platform grant. Rehearsed 10 Nov 2026 on PostgreSQL 18.6 with a
  simulated platform baseline: the revoke removes MAINTAIN for both roles from tables and the
  default ACL while leaving every other privilege intact, and the down file restores both and is
  repeatable (16/16 checks). The generic `scripts/rehearse-migration-rollback.sh` cannot prove a
  grant-only migration — its fingerprint excludes ACLs — so it reports
  `schema_changed_by_migration = no` for migration 12; that is a harness limitation, not a
  migration failure. Hosted `public` has 20 tables and no views, so `ALL TABLES IN SCHEMA` is
  safe there, and 2 of those 20 tables already lack MAINTAIN for `authenticated`.
- The break-glass credential is still configured (see plan above), and no standing
  administrator exists; promotion awaits the operator's account choice and approval.
- No administrator exists at rest; the admin dashboard is unusable until one is provisioned.
- Admin mutation coverage is one adjustment plus refusals; settings, spending and
  reconciliation mutations are not exercised.
- `relforcerowsecurity = false` everywhere by design; keep the service-role key server-only.
- Email confirmation, AI provider settlement, RevenueCat purchase/webhook lifecycle and
  legacy credit migration remain unverified (tracked in `docs/development-tracker.md`).

## Administrator hardening (15 Nov 2026)

| Check | Evidence |
|---|---|
| Unknown settings keys rejected | `unknown_settings_key` from `/settings`, `/spending/settings`, `/credits/settings`, `/credits/supabase/settings`, plus the router-level allowlist for plan, status, user-AI, adjustment and alert-review bodies |
| Types and ranges enforced | `ai:admin:settings:test` covers non-numeric costs, out-of-range costs, plan periods and allocations; values are refused rather than clamped |
| Confirmation preserved | Spending limits still require `confirm: true` and a 3–300 character reason (`confirmation_required`, `reason_required`) |
| Refusals change nothing | The same suite asserts the stored cost is unchanged after every rejected request |
| Audit accuracy | Successful changes record the Supabase administrator id; rejected changes are recorded with `success: false` and an error code |
| Burst protection | Per-administrator fixed window; `429 too_many_admin_changes` with `Retry-After`; reads exempt; other administrators unaffected |
| Duplicate credit adjustments | Adjustment `requestId` is idempotent in the database function and returns `duplicate: true` without a second balance change |
| Revocation | Removing the `admin_users` row returns 403 on the next request with the same still-valid token |
| Ordinary accounts | 403 at AAL2 as well: MFA never grants administrator rights |
| Recovery | Service-role only, refuses accounts not in `admin_users`, removes TOTP factors only |

Remaining gaps: session revocation for a *removed* administrator relies on the per-request
`admin_users` lookup rather than a session deny-list; expired-token handling is verified against
Supabase rather than in the local stub; the rate limiter is per process, which matches this
single-process deployment.

## Account lifecycle (15 Nov 2026)

| Check | Evidence |
|---|---|
| Export requires a session | `GET /api/auth/export` without a cookie returns `401 auth_required` |
| Export is scoped to the caller | The response describes only the signed-in id and its own collections; it is served as an `attachment` |
| Export leaks no secrets | The payload contains no password, salt, verifier or service-role key (asserted on the serialised body) |
| Sign-out-everywhere needs a session | `POST /api/auth/sign-out-everywhere` without a cookie returns `401` |
| Revocation is account-wide | A second session minted for the same account is rejected after revocation, as is the session that requested it |
| Deletion needs a session and typed confirmation | `401` signed out; `400 confirmation_required` for `{}` and for lowercase `delete` |
| Deletion is complete | The user, profile, wallet and subscription rows are gone; a later request with the dead cookie returns `401` and clears it |
| Administrators are protected | With an `admin_users` row, deletion returns `409 administrator_account_protected` and the account still exists |
| The legacy path behaves the same | `auth:test` 33/33: export omits the verifier, revocation kills other sessions, deletion removes the account |

Suites: `npm run auth:supabase:test` 61/61, `npm run auth:test` 33/33, `npm run lint` clean.

Residual risks: the export has no row cap, so a very large account produces a large single
response; deletion wipes the local vault only on the device that made the request (the server
cannot reach another browser's storage); the revocation cutoff is compared in whole
milliseconds, so a session minted in the same millisecond as the cutoff is also revoked.
Hosted end-to-end execution of these three routes remains part of tracker 3.6.

## Registration lifecycle, hosted (15 Nov 2026)

`npm run accounts:registration` creates one disposable `pbj.stage7.*@example.com` account
through the app's own `/api/auth/register` and deletes it at the end. Result: **22 passed, 0
failed**.

| Check | Evidence |
|---|---|
| Account created through Supabase Auth | App registration returned `201`; exactly one hosted user for the address |
| Profile exactly once | `count(profiles)=1`, id equals the auth user id |
| Wallet exactly once, starting credits once | `count(wallets)=1`, plan `free`, `balance=100`, `allocated=100` |
| Free subscription exactly once | `count(subscriptions)=1`, `free`/`active`/`SANDBOX` |
| No unearned ledger entry | `credit_transactions` for the user = 0 |
| Client cannot set its own plan or balance | Registration body carrying `plan`, `credits`, `balance` still produced `free`/100 |
| Duplicate registration | `202` generic response, no second profile or wallet, balance still 100 |
| App session | `200`, `HttpOnly`, `SameSite=Strict`; `/api/auth/me` returned the same hosted id |
| Logout | `200`; the same cookie then returned `401` |
| User cannot manipulate its ledger | Wallet `UPDATE`, subscription `INSERT` and `create_profile_and_wallet` RPC all `42501`; wallet still `free`/100 |
| Deletion cascade | `deleteUser` succeeded; profile, wallet and subscription rows all 0 |

### Email verification: not verifiable on the hosted project yet

The project reports `mailer_autoconfirm: true`: Supabase auto-confirms accounts and sends no
verification email. The gate is implemented and covered locally (unverified login `403`, resend
`202`, 10 resends accepted then `429`, invalid/replayed/already-verified links handled), but the
hosted journey cannot be exercised until Confirm email, Resend SMTP and the token-hash
templates are configured. That is an owner configuration step, not a code gap (tracker 3.4).

Also note `APP_ORIGIN` must match the origin actually serving the app: the hosted project's
redirect allow list and the verification links both derive from it, and a mismatch makes a
delivered link point at the wrong host. The local `.env` currently sets `127.0.0.1:3100`; a
dev server started on another port must have `APP_ORIGIN` set to that origin before verification
is enabled.

## Hosted lifecycle verification (15 Nov 2026)

`npm run accounts:lifecycle` creates two administratively confirmed disposable accounts (the
app's own signup now returns 503 because confirmation email is required but SMTP is not
configured), seeds vault, ledger, usage and billing rows for each, and exercises the lifecycle.
Result: **40 passed, 0 failed**; both fixtures were deleted and the project returned to its two
real accounts.

| Area | Verified | Evidence |
|---|---|---|
| Export | 200 attachment, valid `pbj-account-export-v1` JSON, own account only | counts matched the database for profile, wallet, subscription, ledger, usage, vault, billing aliases and legacy imports |
| Export safety | No other account, no service key, anon key, password or JWT | serialised payload searched for each |
| Deletion | Confirmation required; refused deletion left the account intact | `400 confirmation_required`, then 200 |
| Deletion completeness | Auth user gone; 12 user-owned tables at 0 rows | profiles, wallets, subscriptions, credit requests/transactions, usage events/daily, spend reservations, vault, aliases, legacy imports, admin_users |
| Audit | Evidence preserved, reference redacted, one tombstone | probe row kept action/metadata/success, `target_user_id` nulled; total +1 |
| Deleted identity | Dead cookie 401, login 401, other account untouched | sessions and credentials refused |
| Sessions | Persistence, tampered cookie 401, sign-out-everywhere revoked both sessions | two 200s then two 401s |
| Cutoff edge | A session minted immediately after revocation works | login 200 and `/me` 200 with no delay |
| Password change | Current password required, old password and old session rejected, caller stays signed in | 200, old login 401, new login 200, pre-change cookie 401 |
| Logout | `/me` and `/export` both 401 afterwards | direct API access refused |
| Expired session | NOT TESTED hosted: a 1-hour token cannot be forced to expire; covered by the mocked short-lived refresh test | — |

### RLS and storage matrix

`npm run security:rls-catalog`: 20 public tables, all `relrowsecurity=true`, 14 policies exactly
matching the migrations, no anon table privilege, no authenticated write grant on financial
tables, 10 sensitive routines service-role only. `npm run accounts:rls`: **40/40** with Account A
(administrator) and Account B (ordinary); an AAL1 administrator session is now correctly refused
`403 mfa_required`.

| Table | Ownership | Policy / access |
|---|---|---|
| profiles | `auth.users.id` | own-row SELECT, own-row UPDATE (`auth.uid()`) |
| wallets | `user_id` | own-row SELECT only; writes via service-role RPCs |
| subscriptions | `user_id` | own-row SELECT only |
| credit_requests | `user_id` | own-row SELECT only; writes via RPCs |
| credit_transactions | `user_id` | own-row SELECT only |
| ai_usage_events / ai_usage_daily | `user_id` | own-row SELECT only |
| vault_records | `user_id` | own-row SELECT/INSERT/UPDATE/DELETE |
| credit_actions / credit_plans | reference data | read-only for authenticated |
| admin_audit_log, admin_users, ai_settings, ai_safety_daily, ai_spend_counters, ai_spend_rejections, ai_spend_reservations, billing_customer_aliases, legacy_credit_imports, revenuecat_events | server-owned | RLS on, no policy and no authenticated/anon grant; service role only |

Storage: `listBuckets()` returns none. `vault_records` has own-row policies for ciphertext, but the
current client keeps the journal in browser localStorage and does not sync it there yet; that is a
data-protection gap recorded in `docs/deployment-readiness-8.4.md`, not a Storage-object gap.

### Settings → Account browser review

Signed in with a disposable confirmed account on the running app: the Account card shows the
display name, email, verified and encrypted badges; the password form exposes current, new and
confirm fields with the button disabled until the inputs are valid; "Download my data" issued
`GET /api/auth/export` 200 and showed "Your account data was downloaded."; the delete panel
required the typed word DELETE before enabling, and completing it deleted the hosted account,
returned the app to onboarding, and left `profiles=2` and `admin_users=1`.

Remaining gaps: no in-app way to resend a verification email once signed in (the sign-in screen
and status page cover it), and the "Verified account" badge is static — acceptable while every
account must be confirmed to sign in, but it must read real state if unverified sessions are
ever allowed.

## Stage 8.6 privilege hardening (prepared 17 November 2026, not applied)

Migration 14 (`supabase/migrations/20261118000100_harden_privilege_defaults.sql`) closes the gap a
fresh Supabase project exposed and this document's earlier hosted runs could not show. Supabase's
platform default ACL grants `EXECUTE` on every new function directly to `anon` and `authenticated`.
The earlier migrations end each function with `revoke all … from public`, which removes the `PUBLIC`
grant but leaves those direct role grants in place. Local PGlite replays have no such default ACL,
so they passed. Migration 14 therefore starts by revoking `EXECUTE` from `PUBLIC`, `anon` and
`authenticated` on every existing function, then re-grants only what is justified.

**Not applied to any hosted project.** Every check below is a local replay with Supabase's default
ACL simulated first (`npm run stage86:hardening:test`), not hosted evidence.

### Function permission matrix after migration 14

| Role | EXECUTE |
| --- | --- |
| `anon` | none, on any function in `public` |
| `authenticated` | `is_admin()` only |
| `service_role` | every function in `public` (explicit grant, not a platform default) |
| `PUBLIC` | none on any function created by a migration |

`is_admin()` is the one retained API-role grant, and it is deliberate: `SECURITY DEFINER`, answers
only for `auth.uid()`, returns whether the caller is in `admin_users`, leaks nothing about another
account and mutates nothing. `scripts/verify-two-account-rls.ts` calls it with a real signed-in
session and `security:rls-catalog` asserts it stays callable. Everything else — `reserve_credits`,
`settle_credits`, `refund_credits`, `import_legacy_wallet`, `apply_revenuecat_event`,
`admin_adjust_credits`, `admin_credit_settings_update`, `admin_credit_management`,
`admin_credit_user_detail`, `admin_credit_adjustment`, `admin_reconcile_credit_request`,
`admin_reconcile_ai_spend`, `admin_financial_overview`, `admin_supabase_overview`,
`admin_ai_analytics`, `record_admin_audit`, `is_admin_for`, the trigger functions and the wallet
helpers — is service-role only.

### Table and sequence matrix

| Object | `anon` | `authenticated` |
| --- | --- | --- |
| every public table | no privilege | `SELECT` (RLS decides rows) |
| `profiles` | none | `SELECT`, column-level `UPDATE (display_name, age_band, settings, updated_at)` |
| `vault_records`, `vault_key_wraps`, `vault_devices` | none | `SELECT, INSERT, UPDATE, DELETE` under owner policies |
| `vault_sync_operations` | none | `SELECT, INSERT` only — no `UPDATE`, no `DELETE` |
| `ai_spend_rejections`, `legacy_credit_imports` | none | no privilege |
| every public sequence | none | none |
| `TRUNCATE`, `REFERENCES`, `TRIGGER`, `MAINTAIN` | none | none |

Default ACLs owned by the migration role (`postgres`): functions grant only `service_role`; tables
grant `authenticated` `SELECT` and `service_role` all; sequences grant only `service_role`. A future
table can no longer inherit `INSERT/UPDATE/DELETE` for signed-in users, which is how the sync ledger
acquired its `UPDATE`/`DELETE`.

### Regression coverage

`tests/stage86-hardening.test.ts` (69 checks) installs Supabase's default table, sequence and
function ACLs, proves the function leak exists before migration 14, then applies all 14 migrations
and checks:

- the full function matrix, including 11 escalation attempts by `authenticated` and `anon`;
- the table matrix, the four dangerous privileges and every sequence;
- RLS owner isolation for `vault_records` and `vault_sync_operations`, a foreign-row insert
  refused by the owner policy, and ledger `UPDATE`/`DELETE` refused by privilege;
- legitimate `service_role` operations: `create_profile_and_wallet`, `ensure_wallet`,
  `admin_financial_overview` and full table access;
- future function, table and sequence defaults;
- idempotency, the down file (which restores the escalation state and is marked unsafe), and
  re-application.

Static coverage: `stage86:migrations:audit` (92 checks) fails if any migration defines a function
without a matching `revoke all … from public`, if migration 14 grants anything to `anon`, or if the
hardening migration loses one of its revokes. `security:rls-catalog` gained four hosted checks: no
anon-executable function, only `is_admin()` executable by `authenticated`, and the three default-ACL
rules, plus a `BLOCKED` record when another role owns a default ACL that still grants function
`EXECUTE`.

### Residual limits

- PostgreSQL cannot express “PUBLIC has nothing” in a materialised function default ACL, so a new
  function still inherits the built-in `PUBLIC EXECUTE`. The repository control is the per-migration
  `revoke all … from public`, enforced by the static audit; the catalog audit fails if any public
  function is anon-executable.
- The `supabase_admin` default ACL cannot be altered by `postgres` (not a member). A function or
  table created by that role still inherits the platform grant. Keep public DDL in migrations.
- Nothing here has run against a hosted project. The hosted matrix stays unverified until the
  owner approves applying migrations 1–14 to the disposable project and the catalog audit is
  re-run there.
