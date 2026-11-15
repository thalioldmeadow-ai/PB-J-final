# Permanent administrator provisioning

## Two-factor authentication (15 Nov 2026)

Administrators use an authenticator app (Supabase Auth TOTP). The dashboard prompts for enrollment
on first sign-in, then asks for a 6-digit code on each new password sign-in. The QR code and manual
secret are shown once in the browser and are never stored by the app or written to logs.

**Enforcement is server-side.** For every administrator request the API:

1. verifies the Supabase access token with Supabase Auth (signature, expiry, subject),
2. checks `admin_users` with the service role — the only source of administrator rights,
3. counts that user's *verified* TOTP factors with the service role and refuses an AAL1 session
   with `403 mfa_required` when one exists.

An unknown factor state fails closed (`503 supabase_mfa_state_unavailable`), never as "no factors".
Completing MFA cannot grant administrator access: an ordinary account at AAL2 still gets
`403 administrator_required`.

**Rollout order (avoids locking the administrator out):** enrollment is optional until
`ADMIN_MFA_REQUIRED=true` is set. Leave it unset while enrolling and testing recovery; set it once
the administrator has a verified factor. An administrator who has enrolled is held to AAL2
immediately, whatever the flag says.

**Lost authenticator — recovery:** an operator with the service-role credential runs

```
npm run admin:mfa:recovery -- --email <administrator address> --list
npm run admin:mfa:recovery -- --email <administrator address> --confirm=remove-mfa
```

The script refuses any account that is not in `admin_users`, prints only the email, user id and
factor ids, and removes that account's TOTP factors so the password sign-in can enroll again. It is
not a bypass: it requires the same server credential needed to add an administrator, it targets one
account, and every subsequent dashboard request still needs a fresh AAL2 session. There is no shared
recovery password and no replacement for the retired `AI_ADMIN_TOKEN`.

## Settings validation and mutation protection (15 Nov 2026)

Every administrator mutation declares the properties it accepts. A property outside that allowlist
is refused with `400 unknown_settings_key` before the handler runs, so a misspelt key can no longer
look like a saved change.

| Endpoint | Accepted properties |
|---|---|
| `/settings` | `providers`, `defaultModel`, `backupModel`, `fallbackModels`, `featureModels`, `disabledModels`, `limits`, `warningThresholds`, `modelLimits`, `providerLimits`, `reason`, `confirm` |
| `/spending/settings` | `limits` (or flat limit keys), `warningThresholds`, `modelLimits`, `reason`, `confirm` |
| `/spending/emergency` | `paused`, `reason`, `confirm` |
| `/credits/settings` | `actions`, `plans` |
| `/credits/supabase/settings` | `actions`, `plans` |
| `/credits/supabase/adjustments` | `userId`, `delta`, `reason`, `requestId` |
| `/credits/plan`, `/credits/status`, `/users/ai` | `userId` plus `plan` / `status` / `enabled` |
| `/monitoring/alerts/review` | `alertKey`, `status`, `note` |

Values are type- and range-checked, not clamped: credit costs must be whole numbers 0–10,000, plan
periods 1–3,650 days, allocations up to 1,000,000, reference labels within their length limits.
Out-of-range values return `setting_out_of_range`; malformed bodies return `bad_credit_settings` or
`no_credit_changes`. Nothing is written until validation passes, so a refused request leaves the
stored configuration untouched.

Spending limits, warning thresholds and the emergency pause require `confirm: true` and a 3–300
character `reason`. Every accepted and refused change is audited with the administrator identity,
the values sent and an error code for failures.

**Rate limiting.** Mutating admin routes are limited per administrator to 60 requests a minute
(fixed window, in memory, keyed by the verified Supabase user id). Exceeding it returns
`429 too_many_admin_changes` with `Retry-After`; reads are never limited and other administrators
are unaffected. `ADMIN_MUTATION_LIMIT` overrides the limit; the automated suites run with it high
and set it low only to assert the refusal.

**Duplicate protection.** Credit adjustments carry a `requestId` (8–80 characters). The database
function treats a repeat of the same id as the same operation and returns `duplicate: true` without
changing a balance, so a double-click or a retried request cannot apply a second adjustment.

## Administrator lifecycle and revocation

- `admin_users` is the only source of administrator rights. It is read with the service role on
  **every** request, so deleting the row revokes access immediately — a still-valid JWT, a cached
  tab or a refreshed session all receive `403 administrator_required` on the next call.
- The MFA requirement is also recomputed per request from the account's verified factors, so
  removing a factor lowers the requirement and adding one raises it without a deploy.
- Sessions are not tracked or revocable individually beyond Supabase's own controls; revocation is
  therefore enforced by the per-request `admin_users` check rather than by a session list.
- Administrator rows do not expire. Review `admin_users` when someone changes role, and delete the
  row to revoke. The permanent Gmail administrator is left in place.
- Recovery (`admin:mfa:recovery`) requires the server service-role credential, refuses any account
  that is not already in `admin_users`, and only removes that account's TOTP factors. It cannot
  grant administrator access, and it leaves a complete audit trail in the terminal output.

## Mandatory MFA rollout checklist

**Status: enabled 15 Nov 2026 with the owner's explicit approval.** Steps 1–4 below were completed
and verified first (enrolled factor `77bc291e…`; AAL1 sessions refused `403 mfa_required`; the
account holder confirmed a fresh login demands a code; the read-only recovery check listed exactly
one verified factor). A password-only administrator session is now refused outright.

The checklist that had to pass before enabling:

1. The Gmail administrator has enrolled an authenticator and verified a code.
2. AAL2 access is confirmed against the hosted Supabase project (dashboard data loads after the
   code is accepted).
3. The administrator has signed out and completed a fresh password + code sign-in.
4. `npm run admin:mfa:recovery -- --email <address> --list` has been reviewed and confirmed safe.

**Rollback:** remove `ADMIN_MFA_REQUIRED` (or set it to `false`) and restart the process. No database
or factor changes are involved; enrolled administrators keep needing AAL2 either way.

Impact of enabling it: a password-only session is refused outright with
`403 mfa_enrollment_required` until the account has a verified factor, so an unenrolled
administrator cannot use the dashboard or the API. The rollback is to unset the variable and
restart; enrolled administrators keep needing AAL2 either way. Enabling it is a hosted security
change and requires explicit approval.

## Dashboard sign-in (14 Nov 2026)

The dashboard now signs administrators in with their normal Supabase account: email and password
via `supabase-js` (`src/lib/adminSupabase.ts`, anon key only, stored under the
`pbj.admin.supabase.session` key), restored on load, refreshed automatically, and cleared on
sign-out or expiry. Every request carries the Supabase access token, and the server still verifies
it and checks `admin_users` itself. Ordinary accounts sign in yet get 403; anonymous visitors get
401. No shared token exists, and the service-role key never reaches the browser.

The dashboard is reached at `/#/admin/ai` (the app uses `HashRouter`). It is not behind the
journal onboarding gate, so an anonymous browser sees the administrator sign-in form and gets
401 from the API; ordinary accounts sign in successfully and are refused with 403.

**Test-only monitoring source:** `loadAdminActivityMonitoring` honours
`AI_MONITORING_SOURCE=local` only when `NODE_ENV === "test"`, so the monitoring suite can
aggregate its local ledger while the shared auth stub configures Supabase. Production runs with
`NODE_ENV=production` and cannot satisfy the condition; there is no request-controlled switch.

**Emergency administrator recovery without a token:** promote an existing confirmed account with
`npm run admin:provision -- --apply --email <address>`; if the only administrator is locked out,
promote another existing account the same way. Only someone with database or service-role access
can do this, and every call is audited.

**Status:** active since 14 Nov 2026. `admin_users` contains exactly one row,
`thalioldmeadow@gmail.com` (`015abf3d…`), promoted with
`npm run admin:provision -- --apply --email thalioldmeadow@gmail.com`. The other real account
(`thalioldmeadow@outlook.com`) is deliberately ordinary. Hosted verification the same day:
`admin:endpoints --mutations` 19/19 PASS, anonymous 401, ordinary 403. `AI_ADMIN_TOKEN` remains
configured and is not removed by this work.

## How administrator authorisation works

Every route under `/api/ai/admin` passes through `requireAdmin` (`server/security/adminAuth.ts`):

1. It reads a bearer token (`Authorization: Bearer …`; the legacy `x-admin-token` header is
   still accepted for the dashboard).
2. **Break-glass first.** If `AI_ADMIN_TOKEN` is configured and the digest matches in constant
   time, the request is accepted as a `break_glass` actor. The audit actor is a 16-hex SHA-256
   fingerprint — the token itself is never stored, logged or returned.
3. **Otherwise a Supabase JWT.** The token is verified by calling
   `GET /auth/v1/user` on the project, so signature and expiry are checked upstream rather
   than by decoding unverified claims. The returned subject must be a UUID.
4. **Then the trusted table.** `isSupabaseAdmin(userId)` queries `public.admin_users` with the
   **service-role** key over PostgREST. A `user_metadata` flag, a role claim, a query parameter
   or a browser-supplied value is never consulted.
5. Failure is `401` (no/invalid credential) or `403 administrator_required` (valid user, not an
   administrator). The admin router also sets `Cache-Control: no-store`.

Every mutating route records an attempt row before changing anything and a result row after
(`server/security/adminAudit.ts` → `record_admin_audit`, executable by `service_role` only). If
audit storage is unavailable the mutation is refused rather than applied unrecorded.

## Why ordinary users cannot grant themselves administrator

- `admin_users` has RLS enabled with **no policies**, so no ordinary session can read or write it.
- `authenticated` holds **no** INSERT/UPDATE/DELETE grant on `admin_users`; the attempt fails at
  the privilege check (`42501`), before RLS.
- There is no API route that inserts into `admin_users`. The only write path is the server's
  service-role client, used by the provisioning script below.
- `is_admin()` is `SECURITY DEFINER` and reads only the caller's own membership; it cannot be
  used to add one.

The hosted two-account probe re-checks all four properties on every run
(`npm run accounts:rls`, "Accounts cannot grant or change admin membership").

## Provisioning process (safest order)

A permanent administrator must be a **person's own account**. The operator never creates the
account, chooses a password, or handles a credential: an operator-generated password is a shared
secret that has to be transmitted and rotated, and it breaks per-person attribution.

1. **The person signs up and confirms their email** through the normal app flow, then signs in
   once so the `on_auth_user_created` trigger creates their profile and Free wallet.
2. **Review the account.** Confirm the exact address, that it is email-confirmed, and that a
   profile exists. Do not promote an address you cannot tie to a person.
3. **Dry run** (read-only, prints eligible accounts):
   ```bash
   npm run admin:provision
   ```
4. **Apply, after approval:**
   ```bash
   npm run admin:provision -- --apply --email <person>@<domain>
   ```
   It inserts exactly that user id into `public.admin_users` with the service role, is
   idempotent, and verifies `isSupabaseAdmin()` is true. It never creates an account, never sets
   a password and never prints a secret.
5. **Verify the administrator path** with the server running:
   ```bash
   TEST_ADMIN_EMAIL=<person>@<domain> npx tsx scripts/verify-admin-access.ts
   TEST_ADMIN_EMAIL=<person>@<domain> \
     TEST_ACCOUNT_A_EMAIL=<ordinary>@<domain> \
     npx tsx scripts/verify-admin-endpoints.ts
   ```
   The first covers the read-only dashboard endpoints. The second covers every read route plus
   authorization on every mutating route: by default it sends only non-mutating payloads
   (`/settings/test` dry run, `/test` with a bad provider); add `--mutations` to send
   deliberately invalid bodies and require a 4xx rather than 401/403 — proof the route was
   reached without changing data. Routes that audit before validating may record failed
   attempts when `--mutations` is used.
6. **Re-confirm ordinary users are denied:** `npm run accounts:rls` with the two ordinary test
   addresses → all admin probes 403, `admin_users` writes `42501`.
7. **Only then retire break-glass**, following `docs/security-verification.md`: remove
   `AI_ADMIN_TOKEN` from the host's secret store, restart, confirm the old token is rejected
   while the administrator still gets 200, then remove the operator-token UI in a later release.

## Revocation

```bash
npm run admin:provision -- --revoke --email <person>@<domain>
```

Removes the `admin_users` row only; the account, profile, wallet and audit history stay. Verify
`isSupabaseAdmin()` returns false afterwards. There is no automatic expiry — revocation is a
manual, audited operational action.

## Guarantees and limits

- The service-role key stays server-side; the provision script prints a user id and email only.
- `--apply`/`--revoke` are required for any write; the default is a read-only plan.
- `@example.com` / `@example.test` addresses are refused unless `--allow-test-address` is passed,
  so a disposable fixture cannot become the permanent administrator by accident.
- Multiple administrators are allowed; there is no per-account or per-IP limit in the schema.
- Break-glass remains a shared secret with no per-person attribution and no expiry until it is
  retired. Until a standing administrator exists, it is the only working administrative path.
- Administrator sessions are ordinary Supabase sessions; there is no separate admin MFA factor.
  Enabling MFA for the administrator account is a dashboard/Auth setting and is recommended.
