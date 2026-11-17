# Stage 8.5 deployment readiness

## Status

**Implemented and locally tested; not deployed.** The migration has not been applied to a hosted
Supabase project, no real user data has been migrated, and the sync routes have not been exercised
against a live database. Do not describe cloud sync as live until the checks below pass in preview.

Recovery model requiring owner approval: a user-held recovery key is mandatory, with an optional
separate encryption passphrase. Losing every enrolled device and the recovery key/passphrase makes
the synced copy unrecoverable. Password reset must not be promised as a recovery path. See
`docs/encryption-and-key-management.md`.

## What changed

### Client

- AES-256-GCM record encryption with unique nonces, AAD and a versioned envelope.
- Per-user random DEK, recovery-key wrap, optional passphrase wrap, device record.
- Sync engine with revisions, tombstones, idempotent retry, offline queue, conflict preservation and
  stale-device handling.
- Encrypted IndexedDB cache; lock drops the DEK but keeps ciphertext.
- Migration planner/report and a Settings → Encrypted sync panel.
- Client-side decrypted export merged into the existing account export after unlock.
- Account deletion clears the encrypted local sync cache after the server confirms.

### Server

- `GET /api/sync/pull` and `POST /api/sync/push`, authenticated by the HttpOnly session.
- `GET/POST /api/sync/keyring` for wrapped keys and device enrolment.
- Ownership derived from the session; body-supplied owner ids rejected.
- Requests use the user's Supabase access token, so RLS remains authoritative. The service-role key is
  not used for these routes.
- Envelope-only validation, batch/record size limits and an idempotency ledger.

### Database (not applied)

- `supabase/migrations/20261117000100_personal_data_sync.sql`:
  `vault_key_wraps`, `vault_devices`, `vault_sync_operations`, owner-only RLS, grants and comments.
- Rollback: `supabase/rollback/20261117000100_personal_data_sync.down.sql`.
- `vault_records` is unchanged; key version is stored inside the ciphertext JSON.

## Local evidence

Run on 17 Nov 2026 from the Stage 8.5 worktree:

| Check | Result |
| --- | --- |
| `npm run lint` (`tsc --noEmit`) | pass, 0 errors |
| `npm run sync:test` | 129/129 pass: crypto 38, engine 31, migration 25, protocol 17, rotation 18 |
| `npm run sync:engine:test` | 31/31 pass |
| `npm run security:test` | 58/58 pass (all 13 migrations apply locally; 23/23 public tables have RLS) |
| `npm run auth:test` / `auth:supabase:test` | 33/33 and 74/74 pass (earlier in this pass) |
| `npm run storage:test`, `proxy:test`, `config:test`, `health:test`, `backup:test` | 18/18, 29/29, 25/25, 13/13, 47/47 pass |
| `npm run build` | pass (Vite + esbuild production bundle) |

These are local unit/behavioural tests, not a database, browser or deployment test.

## Required before preview deployment

1. **Owner approval** of the recovery model and of applying the migration.
2. **Apply the migration to a disposable/local Supabase project first**, not production:
   - verify all three tables and every policy;
   - verify an authenticated user can select/insert only their own rows;
   - verify a second user gets zero rows and cannot update/delete the first user's rows;
   - verify `authenticated` cannot read another user's wraps or device rows;
   - run the down migration on the disposable project and confirm only the new tables are removed.
3. **Run the app with Wrangler/workerd or the production Node server against the local database** and
   exercise:
   - signed-out pull/push/keyring → 401;
   - foreign-Origin mutation → 403;
   - setup → recovery key shown once → reload → locked → unlock;
   - two accounts: no cross-account pull, no cross-account keyring read, conflicting record ids do
     not leak;
   - create/update/delete a journal entry and a task, sync two browser profiles, verify tombstones and
     revisions;
   - offline edit → reconnect → upload; duplicate/retried push → one revision;
   - simultaneous edit → conflict preserved, both resolutions behave;
   - wrong recovery key, wrong passphrase, tampered ciphertext and moved record → fail closed;
   - account deletion → records, wraps, devices and operation rows removed; local encrypted cache
     cleared.
4. **Inspect browser console/network** for errors, plaintext leakage and unexpected third-party
   requests; confirm response content types.
5. **Build and boot the production bundle**, confirm `/api/health`, `/api/auth/config` and `/api/sync/*`
   behaviour with configuration present and absent.
6. **Confirm backup coverage** for the new tables and rehearse restore with wrapped keys. Without
   `vault_key_wraps`, restored ciphertext cannot be unlocked.

## Deployment order (after approval)

1. Back up the current database.
2. Apply the migration to preview.
3. Deploy the server/client build to preview.
4. Run the checks above.
5. Ask a small number of users to enable sync and migrate; monitor failures without logging
   plaintext or keys.
6. Only then apply to production and publish.

## Rollback

- Application: redeploy the previous commit; the client falls back to local-only storage. Existing
  ciphertext in `vault_records` remains but is not used by the old client.
- Database: run the down migration. This drops wrapped keys, device rows and the operation ledger, so
  keep a backup if the same DEK must be reused. Do **not** drop `vault_records`; it is pre-existing.
- Users who enabled sync but roll back should keep their recovery key; without the wraps the
  ciphertext cannot be recovered.

## Known limitations

- No hosted migration, deployment, real-data migration or two-device production test.
- Key rotation is implemented as a new DEK under the same recovery key and is resumable; see
  `docs/stage-8.5-verification-report.md`. It is not database- or two-device-tested, old wraps are
  retained, and recovery-key replacement is not implemented.
- Device rows are metadata/enrolment only; cryptographic revocation needs rotation.
- The live write bridge currently re-encrypts the whole changed collection, which is correct but
  creates extra revisions.
- The Settings panel was checked in a disposable legacy local account: it rendered, showed the
  expected `unavailable` status, and lock/sign-in returned to the app. Setup, migration, rotation and
  conflict states were not exercised because legacy auth has no Supabase sync session.
- The `vault_records` RLS policies predate this stage and still rely on the existing
  `auth.uid() = user_id` rules; re-verify them on the disposable database.
