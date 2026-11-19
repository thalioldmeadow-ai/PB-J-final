# Account deletion: the self-service flow, what it removes, and what it cannot

**Status:** implemented and verified 19 Nov 2026 on the disposable Stage 8.6 project
(`PBJ-Stage86-Test`, ref `bzexlprowonjnlofbetm`) with two synthetic accounts and two independent
browser origins. No production project, hosted auth setting or migration was contacted. No migration
was needed for this scenario: the gap found by the audit was in the application server, not the schema.

The original schema note (migration 11, `audit_log_account_deletion`) is still accurate and is
summarised under "Audit log" below.

## The user path

`Settings → Your data → Delete my account` opens an inline confirmation panel that states the
deletion is permanent, that this device's encrypted copy is removed, that changes another device has
not synced cannot be recovered, and that administrator accounts are refused. The user must type
`DELETE` exactly; the confirm button is disabled otherwise. Cancel closes the panel and touches
nothing. **Merely opening Settings never deletes anything** (checked against `/api/auth/me`).

The panel calls `DELETE /api/auth/account` with `{"confirm":"DELETE"}`. The server answers only after
it has deleted the identity and read the stored rows back. On success the browser removes its local
copy and returns to the sign-in screen, where a one-time notice says
"Your account and its server-side data were deleted."

## Authorisation

| Control | Behaviour |
| --- | --- |
| Session | `requireAuth`; signed-out or forged/expired cookie → `401 auth_required`. |
| Target | Always `authUser(req).id` from the encrypted HttpOnly session cookie. A `userId`, `id` or `user_id` in the body is ignored. |
| Confirmation | Exact `confirm === "DELETE"`; missing, boolean or lowercase → `400 confirmation_required`. |
| Administrators | `409 administrator_account_protected`; an admin cannot delete themselves through the app. |
| CSRF | Session cookie is `SameSite=Strict`; the route requires a JSON body. |
| Repeat | A second deletion of the same account is harmless: GoTrue returns 404, which the server treats as already deleted, verifies, and reports success. |

**Deliberate design decision:** deletion requires a live session and the typed word, but not the
account password again. The project's change-password route *does* require the current password, so a
stolen live session can delete the account even though it cannot change its password. This is recorded
as a limitation and a recommended follow-up (password step-up before irreversible deletion), not
silently accepted as equivalent.

## Server steps (`server/supabaseAuth.ts`, `server/auth.ts`)

1. Refuse administrators.
2. `DELETE /auth/v1/admin/users/<id>` with the service role (cascades inside GoTrue's transaction).
3. Read the profile row back. If it survived, delete the profile explicitly (which cascades to every
   table that references it) and read again.
4. Delete the account's user-scoped `ai_spend_counters` and `ai_safety_daily` rows, which are keyed by
   `scope_id = user_id::text` and have **no foreign key**, then read them back.
5. Revoke every session for the account (per-user cutoff plus a global Supabase logout) and clear the
   session cookies.
6. Respond `{ok: true, verified: true}`. If rows remain, respond `503 account_deletion_incomplete`
   (sessions are still revoked, so a half-deleted account cannot stay signed in). If the read-back
   itself is unavailable, respond success with `verified: false` and a message that says the stored
   rows could not be confirmed — never a bare success claim.

A GoTrue failure returns `503 account_deletion_failed` **before** any local or session change, so the
account and its journal stay usable and the deletion can be retried.

## Deletion inventory

| Data | Location | Mechanism | Automatic | Verified | Retention |
| --- | --- | --- | --- | --- | --- |
| Auth user, identities, sessions, refresh tokens | `auth.*` | GoTrue admin delete | Yes | Yes | None |
| Profile | `profiles` | `on delete cascade` | Yes | Yes | None |
| Wallet, subscription, credit requests/transactions | `public` | cascade from profile | Yes | Yes | None |
| AI usage events/daily, spend reservations/rejections | `public` | cascade | Yes | Yes | None |
| Billing aliases, legacy credit imports | `public` | cascade | Yes | Yes | None |
| Vault records, key wraps, devices (including revoked), sync ledger | `public.vault_*` | cascade from `auth.users` | Yes | Yes | None |
| Administrator membership | `admin_users` | cascade from profile | Yes | Yes | None |
| User-scoped spend/safety counters | `ai_spend_counters`, `ai_safety_daily` | explicit delete by `scope_id` | Yes | Yes | None |
| RevenueCat webhook events | `revenuecat_events` | `matched_user_id` set null | Yes | Yes | Event record kept (payment history), account reference nulled |
| Global AI settings | `ai_settings` | `updated_by` set null | Yes | Yes | Row kept (not user data), editor reference nulled |
| Admin audit log | `admin_audit_log` | `BEFORE DELETE` trigger redacts four reference columns | Yes | Yes | Evidence kept; one `account.deleted` tombstone with **no** account identifier |
| Local account entry, encrypted vault, session key, onboarding/pending-email keys | browser localStorage/sessionStorage | client deletes on success | Yes | Yes | None |
| Encrypted sync cache and pending queue | browser IndexedDB | `clearForDeletion()` deletes the per-account state | Yes | Yes | None |
| Other devices' local vault, cache, queue and downloaded ciphertext | other browsers | **none** | No | — | Remains until that device is wiped |
| Previously exported files, backups, point-in-time recovery | user/operator storage | **none** | No | — | Remain |
| Payment-provider records, GoTrue/platform logs | third parties | **none** | No | — | Remain under their policies |

The browser's two retained keys after deletion are `serene.sync.device.v1` (a random device id, not
personal) and `serene-structure-settings` (theme/font preferences, not account data). Verified in the
live run.

## Failure behaviour

| Failure | Result |
| --- | --- |
| Invalid/expired session | `401`, nothing changed. |
| GoTrue error | `503 account_deletion_failed`; account, session and local vault intact; retry succeeds (tested with a mock 500). |
| Cascade failure inside Postgres | The deletion is one transaction: the auth row and its rows roll back together (tested by injecting a failing `BEFORE DELETE` trigger). |
| Profile/counters left behind | Explicit cleanup, then `503 account_deletion_incomplete`; sessions revoked; message tells the user to contact support. |
| Read-back unavailable | Success with `verified: false` and an explicit "could not confirm" message. |
| Network drops after the server acted | Client keeps its local data and shows "The server did not confirm the deletion, so nothing on this device was removed. Sign in again and retry." If the account is already gone, retrying cannot sign in; clearing site data removes the local copy. This is the one unavoidable ambiguous case, and the UI never claims success. |
| Retry after success | `401` (session gone) or `404`-treated-as-success at the server; no error and no double delete. |
| Local cleanup throws | The user is still signed out and the screen is not left claiming a live account; the notice names the local copy that could not be cleared and points at clearing site data. |

## What the live run proved (19 Nov 2026)

Two synthetic accounts, a real browser origin for A and a second independent origin
(`localhost` vs `127.0.0.1`, separate localStorage/IndexedDB/device id) for A's second device.
Server rows were seeded in every user-owned table, and A had 8 encrypted collections (journal, tasks,
mood, meals, budget, cycle, health, assistant), 8 vault records, a key wrap, an enrolled device and 8
ledger entries.

- Confirmation: opening Settings, opening the panel, typing lowercase, and Cancel all left
  `/api/auth/me` at 200 with 9 local vault keys. Signed-out and forged-cookie requests returned 401.
- A one-shot transport failure produced the "did not confirm" message with the account, session and
  all 9 local keys intact; the immediate retry then deleted the account.
- Success: sign-in-screen notice, `401` on `/api/auth/me`, `serene.accounts.v1` empty, zero
  `serene.vault.v1.*` keys, no session key, no onboarding or pending-email keys, zero IndexedDB
  entries.
- Database: zero rows for A in profiles, wallets, subscriptions, credit requests/transactions,
  billing aliases, legacy imports, AI usage (events and daily), spend reservations/rejections, vault
  records/wraps/devices/operations, revenuecat references and user-scoped counters; the auth record is
  gone; audit rows survive with all references redacted and a tombstone exists; Account B keeps its
  profile, wallet, subscription and auth record.
- The second device: `/api/auth/me`, pull and re-enrol returned 401, sign-in with the deleted
  credentials returned 401, and its two queued edits plus 9 local vault keys remained — data outside
  the application's reach, as documented. It could not upload or recreate the account.
- Cleanup: both accounts were then deleted through the same route; the disposable project ended with
  **0 auth users and 0 rows in every public table**.

## Tests

```bash
npm run accounts:deletion:test   # 38 checks, embedded PostgreSQL, migration chain included
npm run auth:supabase:test       # 120 checks, real router with a mocked Supabase boundary
```

`accounts:deletion:test` now inserts a real row in every user-owned table (including each
`vault_*` table and a revoked device), deletes the account the way GoTrue does, and asserts zero
residual references, retained payment history with a nulled reference, the global settings row with a
nulled editor, the tombstone, the immutability rules, and that a failing cascade rolls the whole
deletion back and can be retried. It also documents that a pure cascade leaves the user-keyed
counters, which is why the server erases them explicitly.

## Audit log (migration 11, unchanged)

`admin_audit_log` references `profiles(id)` with `ON DELETE SET NULL` and is append-only. Migration
11 permits exactly one mutation: references may move from a value to `NULL`, never be repopulated or
re-pointed, and the `BEFORE DELETE` trigger on `profiles` performs the redaction and writes one
system tombstone. Evidence columns (action, metadata, success, request id, timestamps) are byte-identical
before and after. Deleting an account therefore keeps the fact that an administrator acted, without
retaining who was deleted.

## Test gaps and whether they matter

| Gap | Position |
| --- | --- |
| Closing the tab mid-request | Not required by the roadmap. The risky case is a lost response after the server acted, which is covered: the client keeps its data, shows the “did not confirm” message, and a retry is idempotent because a missing auth user is treated as deleted. Closing the tab only loses the local cleanup step, which the next sign-in completes. |
| A genuinely expired Supabase access token | The JWKS verifier rejects expired tokens and the session refreshes an expired access token (covered by `security:admin` and `auth:supabase` tests). The live deletion run used a revoked/deleted session, which exercises the same `401` branch. No separate live expiry wait is required by Section 2. |
| Password step-up before deletion | Not required by the current roadmap. Change-password already requires the current password; deletion relies on a live session plus the typed word. This is recorded as an optional future security improvement, not an acceptance gap, and was deliberately not added in this scope. |

## Limits

- **Other devices are not erased.** A device that already downloaded ciphertext and key material keeps
  it, and a device with a queued offline edit keeps that queue; after deletion it cannot upload,
  re-enrol or sign in. Clearing that device's site data is the only removal.
- **Exports and backups are not recalled.** Any file the user downloaded and any database backup or
  point-in-time snapshot retains the data under its own retention policy.
- **Third parties** (payment provider, mail provider, platform logs) are outside this flow.
- **No password step-up** for deletion; see Authorisation.
- **Administrator accounts** cannot be self-deleted here by design.
- The tombstone does not name the account, so proving *which* account was deleted relies on GoTrue
  logs at deletion time.
