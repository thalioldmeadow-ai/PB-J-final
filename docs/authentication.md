# Authentication and account creation

## Current model

Supabase Auth is the account provider only when `SUPABASE_AUTH_ENABLED=true` and
`SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` are configured. With
the credentials present but the flag false, the app stays on the legacy account path for
the staged connection. The live encrypted journal is unchanged and still uses the
browser-local vault password.

The browser never receives a Supabase access token or refresh token. It sends email and
password only to this app's own `/api/auth/*` routes. The server calls Supabase Auth and
sets an encrypted, `HttpOnly`, `SameSite=Strict` `serene_session` cookie. In production
the cookie is also `Secure`.

The server-side session contains the Supabase user id plus the access and refresh tokens,
encrypted with AES-256-GCM using a key derived from the server-only service-role key. A
small `data/supabase-sessions.json` file records logout revocations and per-user cut-off
times; it never contains passwords or journal data and is mode `0600`.

## Registration

`POST /api/auth/register` accepts only:

- display name
- email
- password
- `acceptedTerms: true`

It ignores any `userId`, `plan`, `balance`, `credits`, `subscriptionStatus` or admin field.
The server validates the email, an 8-character minimum password and the terms flag, then
calls Supabase Auth signup with `data.display_name`.

The existing `auth.users` trigger calls `create_profile_and_wallet`. The server also calls
that idempotent RPC after signup, login and verification as a safety net. A new user gets:

- one `public.profiles` row;
- one `public.wallets` row on the Free plan with the seeded 100-credit daily allocation;
- one `public.subscriptions` row with plan `free`, status `active`, environment `SANDBOX`,
  and no RevenueCat customer/product reference.

The wallet primary key is `user_id`; `ensure_wallet` uses `insert ... on conflict do
nothing`. Repeated registration, login, refresh or page loads cannot mint another wallet
or another credit allocation.

Unverified accounts cannot log in and therefore cannot obtain a session cookie. The server
checks Supabase's `email_confirmed_at` on login, verification and refresh, not a browser
flag or user-editable metadata.

## Email verification

Supabase's confirmation email must point at the server callback with the token hash, not
at the default `{{ .ConfirmationURL }}` (whose session arrives in a URL fragment).

In Supabase Dashboard → Authentication → Email Templates → Confirm signup, use a link like:

```html
<a href="{{ .RedirectTo }}?token_hash={{ .TokenHash }}&type=signup">
  Verify my email
</a>
```

The server receives `GET /api/auth/callback?token_hash=...&type=signup`, exchanges the
token on the server, sets the session cookie, and redirects to
`/#/auth/verified?status=success`.

Invalid, expired, replayed or already-used links redirect to the failure state with a
generic reason. That page can resend the verification email. Opening the link on another
device verifies the Supabase account on that device; the encrypted journal still has to be
unlocked on the original device because it never leaves that browser.

`POST /api/auth/resend-verification` returns the same generic response whether or not an
account exists.

## Login and sessions

`POST /api/auth/login` validates credentials through Supabase Auth. A session is issued
only when the email is confirmed. Invalid credentials, unknown email and wrong password
share one generic response.

The encrypted cookie is refreshed automatically when its access token is within two
minutes of expiry. Refresh failure, logout or a revoked session clears the cookie. A page
reload keeps the browser session; closing the tab still locks the local vault because the
unlocked AES key lives in `sessionStorage`.

Logout calls Supabase and records a server-side revocation, so a copied old cookie is
rejected rather than merely being cleared in the current browser.

## Password reset

`POST /api/auth/forgot-password` calls Supabase recover and always returns the same message,
so it does not reveal whether an email has an account.

In Supabase Dashboard → Authentication → Email Templates → Reset password, use:

```html
<a href="{{ .RedirectTo }}?token_hash={{ .TokenHash }}&type=recovery">
  Reset my account password
</a>
```

The server callback exchanges the recovery token and sets a separate short-lived,
encrypted, HttpOnly `serene_reset` cookie, then redirects to `/#/auth/reset?status=ready`.
`POST /api/auth/reset-password` updates the Supabase password and revokes existing
sessions. It does not receive, derive or change the local journal key.

**Journal password warning:** the Supabase account password and the local journal password
are separate locks. If a person resets the account password, entries already encrypted on
this device are still encrypted with the old journal password. The sign-in flow detects
that mismatch and asks for the previous journal password instead of replacing or deleting
the vault. Resetting the account password cannot recover a forgotten journal password.

## Password reset with a recovery code (no email)

Email reset depends on mail delivery. Recovery codes work without it.

- **Codes:** ten single-use codes of 16 characters (`XXXX-XXXX-XXXX-XXXX`) from an
  unambiguous 31-symbol alphabet (no 0/O, 1/I/L), about 79 bits each, made on the server with
  `crypto.randomBytes`. Input is case-insensitive and ignores spaces and dashes.
- **Storage:** migration 16 adds `public.auth_recovery_codes`. Only
  `HMAC-SHA-256(code)` is stored, keyed by a value derived from the server secret
  `AUTH_SECRETS_KEY`, so a copy of the table cannot be checked against guesses offline. The
  table is server-only: RLS on, no policy, no grant to `anon` or `authenticated`. It cascades
  from `auth.users`.
- **Making codes:** `POST /api/auth/recovery-codes` requires the session and the current
  password, so a stolen cookie cannot mint a way back in. A new set replaces the old one in
  one transaction (`replace_recovery_codes`). `GET /api/auth/recovery-codes` returns only
  counts. A new account is offered its codes right after its first sign-in; anyone can make
  or replace them in Settings → Account → Recovery codes.
- **Using a code:** `POST /api/auth/recover-with-code` takes email, code, new password and
  confirmation. The new password is validated before a code is spent. `consume_recovery_code`
  matches email and code and marks the code used in a single statement, so a code works once
  even under concurrent requests. If Supabase then refuses the password, the code is put
  back. On success every session is revoked. Wrong code, used code and unknown email all get
  the same `401 recovery_code_invalid`.
- **Limits:** 10 attempts per 15 minutes per address from one IP, and per address from any
  IP. These counters are in memory, so a server restart resets them.
- **Administrators** never match (`consume_recovery_code` excludes `admin_users`) and cannot
  make codes; they use `npm run admin:mfa:recovery`, so a code cannot bypass MFA.
- **Journal:** a code resets the account password only. The device's journal keeps its own
  password, exactly as with the email reset above.

## Sign in with Apple

Offered when `APPLE_SIGN_IN_ENABLED=true` and Supabase Auth is on (`/api/auth/config`
reports `apple: true`). The browser still never receives a Supabase or Apple token.

**Web flow (Safari and a wrapped app).** `GET /api/auth/apple/start` creates a PKCE verifier,
seals it into a 10-minute `serene_apple` cookie (`HttpOnly`, `SameSite=Lax` because the return
from Apple is a cross-site navigation, `Path=/api/auth/apple`), and redirects to Supabase
`/auth/v1/authorize?provider=apple` with the S256 challenge. Supabase returns to
`/api/auth/apple/callback?code=…`; the server exchanges the code with `grant_type=pkce`, sets
the normal `serene_session` cookie (still `SameSite=Strict`) and redirects to
`/#/auth/apple?status=success`. A code is useless in a browser without the matching verifier,
which also prevents login CSRF. Failures redirect with a generic reason.

**Native flow (iOS app, later).** `POST /api/auth/apple/native` takes `{ idToken, nonce,
authorizationCode?, name? }` from `ASAuthorizationAppleIDCredential`. Supabase verifies the
token with `grant_type=id_token` and the raw nonce (Apple was given its SHA-256). Apple shares
the person's name only on the first authorisation, so the route saves `name` when the profile
still has the email-derived default.

**Journal password.** Apple gives no password to derive the journal key from. After Apple
sign-in on a device with no journal for that account, the app asks the person to choose a
journal password (`pendingVault.mode = "create"`); on later visits it asks for that password
(`"unlock"`). The journal is encrypted exactly as before. It cannot be recovered if forgotten.

**Hide My Email.** The account email may be `@privaterelay.appleid.com`. Email reset is not
useful for those accounts and Apple-only accounts have no password, so Settings hides
Change password and Recovery codes for them.

**Same email as a password account.** Supabase links identities that share a verified email,
so signing in with Apple lands on the same profile and wallet.

**Token revocation on deletion.** App Review guideline 5.1.1 and Apple TN3194 require revoking
the Sign in with Apple token when an account is deleted. The server keeps Apple's refresh
token in `public.auth_apple_tokens`, sealed with AES-256-GCM under a key derived from
`AUTH_SECRETS_KEY` (server-only table, cascades on deletion). For the native flow the token
comes from exchanging `authorizationCode` with Apple using the bundle ID; for the web flow it
is stored when Supabase passes `provider_refresh_token`. `DELETE /api/auth/account` revokes it
with `POST https://appleid.apple.com/auth/revoke` before deleting the account, and reports
`apple: "revoked" | "none" | "failed" | "not_configured"`. An Apple outage does not block
deletion. The client secret is a 5-minute ES256 JWT signed with the `.p8` key.

**Owner setup.**

1. Apple Developer: an App ID with Sign in with Apple, a Services ID for the web (with
   `https://<project-ref>.supabase.co/auth/v1/callback` as its return URL), and a signing key
   (`.p8`).
2. Supabase → Authentication → Sign In / Providers → Apple: the Services ID (and the bundle ID
   for native) and the generated client secret. **The secret expires after six months**; put a
   reminder in the calendar, or Apple sign-in fails with `invalid_client`.
3. Supabase → Authentication → URL Configuration: add `<APP_ORIGIN>/api/auth/apple/callback`.
4. Render: `AUTH_SECRETS_KEY` (once; changing it invalidates every recovery code and stored
   Apple token), `APPLE_SIGN_IN_ENABLED=true`, and for revocation `APPLE_TEAM_ID`,
   `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY`, `APPLE_SERVICES_ID`, `APPLE_BUNDLE_ID`.
5. Apply migration 16 (disposable project first).

Tests: `npm run auth:recovery:test` (routes, Supabase and Apple mocked at the HTTP boundary)
and `npm run auth:recovery:sql:test` (migration 16 against embedded PostgreSQL).

## Account export, deletion and session revocation

All three routes require the encrypted session cookie; a signed-out request gets `401`
`auth_required`. They add no bearer token and accept no user id from the browser, so they
can only act on the signed-in account. Settings → Account exposes them.

**`GET /api/auth/export`** returns `pbj-account-export-v1` as a download attachment: the
account identity, profile, wallet, subscription, credit requests, credit transactions, AI
usage events, daily usage, billing customer aliases, legacy credit imports and every
`vault_records` row. The journal is included only as the
ciphertext the server stores — the export cannot decrypt it, and the endpoint never returns
a password hash, salt, verifier, Supabase token, service-role key or another account's rows.
The legacy store exports the account record without its `authHash`.

**`POST /api/auth/sign-out-everywhere`** records a per-user revocation cutoff and calls
Supabase logout with `scope=global`. Every session issued at or before the cutoff is rejected
by `resolveSupabaseSession`, including the one that made the request, and the cookie is
cleared. A session minted immediately afterwards is dated one millisecond past the cutoff, so
it is never rejected by the sign-out it followed. On the legacy path every stored session for
the account is deleted.

**`POST /api/auth/change-password`** requires the current password, a new password of at least
eight characters and a matching confirmation. It proves the old password through Supabase
before the service role sets the new one, then revokes every session for the account and
issues a fresh cookie to the caller. So a stolen cookie alone cannot change the password or
lock the owner out, and other devices are signed out. The journal password is not touched.

**`DELETE /api/auth/account`** requires the body `{ "confirm": "DELETE" }` (exact case, not
a boolean). It deletes the Supabase user with the service role, which cascades to profile,
wallet, subscription, credit requests, credit transactions, usage events, daily usage,
reservations, vault records and billing aliases, and lets the audit trigger redact its
references. The server also records a revocation cutoff and clears the cookie, so the dead
session is rejected even if the browser kept a copy. The client then removes the local
account record and that account's encrypted vault keys from this browser.

**Administrator protection:** deletion returns `409 administrator_account_protected` when
the account has an `admin_users` row. Administrators are removed through
`scripts/admin-provision.ts` and the recovery procedure, never through this route, so a
session takeover cannot delete the operator identity or its audit trail.

The routes remain mounted in the legacy password mode used before Supabase activation, but
the account record there holds no journal data.

## Existing local users

Existing browser-local vaults are preserved. The local account id, salt, encrypted check
value and every `serene.vault.v1.*` record are untouched, and the completed onboarding
marker is copied to the Supabase user id after the first successful account login.

A local-only account has no Supabase identity, so it cannot sign in until the person
creates a Supabase account with the same email (preferably using the same password as the
local journal). The Supabase account is not linked automatically to a legacy wallet or
journal without proof of ownership. Legacy wallet claiming remains a separate, explicit
endpoint and is not triggered by registration.

## Manual Supabase configuration

1. Apply the nine migrations in filename order. The current list and the
   `npx supabase db push --remote` command are in `supabase/README.md`.
2. Set `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `APP_ORIGIN`
   and `SUPABASE_AUTH_ENABLED=true` on the server. Never expose the service-role key to
   the browser. Leave the flag false while only testing the connection.
3. In Authentication → URL Configuration:
   - set the Site URL to the app origin;
   - add `<APP_ORIGIN>/api/auth/callback` to the redirect allow list;
   - add the localhost and preview callback URLs if those environments are used.
4. Keep “Confirm email” enabled. Configure custom SMTP for production; Supabase's default
   email service is rate-limited and intended for testing.
5. Replace the Confirm signup and Reset password templates with the token-hash links above.
6. Keep the server's `NODE_ENV=production` in production so cookies receive `Secure`.

## Development fallback

If the three Supabase server values are absent, `/api/auth/config` reports
`provider: "password"` and the pre-migration JSON account store in `data/auth.json` is
used. That path exists only so the old app can still run during migration. It does not send
verification email. Once Supabase is configured, the legacy session cookie is not accepted
by the app's account or AI routes.

## Verification status

The Supabase HTTP adapter is tested against a mocked Supabase boundary in
`npm run auth:supabase:test` (63/63, including the callback `redirect_to`, resend
throttling and every invalid/expired/already-used link case). The database trigger, wallet,
subscription and RLS behaviour is tested against embedded PostgreSQL in
`npm run supabase:test` (28/28), `npm run security:test` (58/58) and
`npm run accounts:deletion:test` (27/27).

**Hosted run, 15 Nov 2026:** `npm run accounts:registration` created one disposable account
through `/api/auth/register` and verified 22 facts against the real project, then deleted it.
The account had exactly one Supabase user, profile, wallet (free, 100/100) and Free/SANDBOX
subscription, no signup credit transaction, ignored browser-supplied plan/credit fields, and
no new rows on duplicate registration. The app issued an HttpOnly `SameSite=Strict` session
for that user, `/api/auth/me` identified the same id, logout succeeded and the old cookie was
rejected. A real user JWT was refused with `42501` on wallet update, subscription insert and
`create_profile_and_wallet`, leaving the balance untouched. Deletion cascaded to 0 rows.

### Email verification is currently off on the hosted project

`GET /auth/v1/settings` reports `mailer_autoconfirm: true`, so Supabase **auto-confirms every
new account and sends no verification email**. The server-side gate is correct and tested, but
there is no hosted unverified state to exercise, and the "verify your email" requirement is
not in force in production yet. Enabling it needs owner action in the Supabase Dashboard:

1. Authentication → Sign In / Providers → Email → enable **Confirm email**.
2. Authentication → SMTP Settings → custom SMTP from Resend (`smtp.resend.com`, port `465`,
   user `resend`, password = the Resend API key), with a verified From address.
3. Replace the Confirm signup and Reset password templates with the token-hash links shown
   above, so the session never arrives in a URL fragment.
4. Add `<APP_ORIGIN>/api/auth/callback` to the redirect allow list, and make sure
   `APP_ORIGIN` equals the origin the app is actually served from.
5. Register one disposable account and complete a real delivered-email journey before
   treating verification as live.

No key belongs in chat or in the repository: the Resend API key goes into the Supabase
Dashboard's SMTP settings, and the server keeps none.
