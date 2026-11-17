# Stage 8.5 verification report

**Date:** 17 November 2026  
**Scope:** encrypted personal-data sync, recovery keys, key rotation, account lifecycle, migration safety and the Stage 8.5 migration.  
**Baseline:** `907fb08` (`PB&J Stage 8.5: secure personal data synchronisation`), verified and hardened in the working tree before the follow-up commit.

## Verdict

Stage 8.5 is **locally implemented and locally verified**. It is **not hosted-verified** and not
approved for production. No hosted Supabase migration, deployment, hosted account, real user data,
production key or DNS change was made during this pass.

- Cross-device sync is **not proven**. The engine and protocol have behavioural tests with an
  in-memory remote; no real two-browser run has been performed.
- Two-account isolation is **not proven against a database**. Ownership is session-derived and the
  RLS policies are present, but only static review and local policy tests cover them.
- Recovery after a hosted password reset is **not proven**. Local cryptography and the intended
  flow are tested; hosted auth and a real second device were out of scope.
- Recovery-key replacement is **not implemented**. Key rotation is implemented and resumable.
- Key rotation preserves access to mixed old/new records, but an offline old device can still create
  records under the old key version after a rotation. Those records remain readable but require a
  later conversion pass.

## Evidence categories

| Category | What was actually verified | Status |
| --- | --- | --- |
| Locally verified | Typecheck, build, crypto, engine, migration, protocol, rotation, security and auth suites; local-only browser flows | Pass for the checks listed below |
| Disposable-database verified | Migration apply/rollback, RLS, two-account isolation, real HTTP sync | **Not run** |
| Hosted verified | Hosted migration, hosted sync, hosted recovery, two devices, sample data | **Not run** |
| Not tested | Hosted password reset, real device revocation, real second-device restore, production backup/restore of wraps | **Not tested** |

## Local test results

Run from this worktree on 17 November 2026:

| Command | Result |
| --- | --- |
| `npm run lint` (`tsc --noEmit`) | pass, 0 errors |
| `npm run sync:test` | **129 checks pass**: crypto 38, engine 31, migration 25, protocol 17, rotation 18 |
| `npm run security:test` | pass, 58/58 (local migration apply and RLS catalog expectations) |
| `npm run auth:test` | not rerun in this pass; earlier result 33/33 |
| `npm run build` | pass; Vite client chunk 2.5 MB and the pre-existing `import.meta` CommonJS warning |

The sync suites are unit/behavioural tests with an in-memory remote. They do not replace a database,
HTTP, browser or deployment test.

## Findings and fixes in this pass

### Fixed

1. **Operation-id reuse could redirect a retry.** The idempotency ledger accepted an existing
   `operationId` without checking that it belonged to the same `(collection, recordId)`. A client
   could replay an operation id against a different record and receive another record's result.
   `server/sync.ts` now returns `conflict` when the stored tuple differs.
2. **Tombstones used sanitised, not raw, record ids.** Deleted local items could leave a remote row
   alive or delete the wrong id. Tombstone planning now uses the raw local item id, matching the id
   used for upserts.
3. **Activation did not seed known local ids.** Existing items could be re-created under new ids.
   Activation now seeds `knownIds` from `storage.allCollections()`.
4. **Hydration and shopping-list data were invisible to migration.** The storage key list omitted
   `HYDRATION` and `SHOPPING_LIST`; both were added.
5. **Unlock only loaded one key version.** After rotation, older records could not decrypt. Unlock
   now tries every recovery/passphrase wrap and retains all unlocked key versions for the session.
6. **Device enrolment was not published after unlock.** `unlock` now publishes the device row (and
   merges the wraps) so the Settings/device metadata path is exercised.
7. **`addPassphrase` could publish stale wraps.** It now publishes only the current key version's
   wraps, merging older versions into local state.
8. **No conflict resolution API/UI.** The service now exposes `getConflicts`/`resolveConflict`, and
   Settings offers explicit “keep local”/“use remote” choices.
9. **Key rotation was missing.** Added a new-DEK rotation under the same recovery key, one record at
   a time, with resume-on-interruption and no deletion of old records/wraps.
10. **Local-only signed-in status was misleading.** The Settings panel said “Sign in with an account”
    even while a legacy local account was signed in. It now explains that encrypted sync requires a
    Supabase-backed account.
11. **Privacy copy contradicted sync.** Settings, onboarding and the account panel said the journal
    “never leaves this device” / “nothing is uploaded”. They now describe optional encrypted sync,
    ciphertext upload and the separate recovery secret.
12. **Health goals were plaintext.** Nutrition calorie goal/tracking were direct localStorage
    writes. They now live in the encrypted `serene_health_settings` collection; legacy plaintext
    values are migrated once and removed.
13. **`__adopted` marker was decrypted as a collection.** Vault unlock produced a noisy
    `InvalidCharacterError` on every unlock. The marker is now skipped.

### Audited, not changed

- `vault_records` remains a pre-existing text column; the server stringifies envelopes and
  `rowToSyncRecord` accepts both text and object JSON. This is compatible but less strict than a
  `jsonb` column; no schema change was made.
- `ThemeProvider` still stores UI preferences (`serene-structure-settings`) in localStorage.
  These are theme, font size, layout and assistant-age-band preferences, not journal or health
  records.
- Mood custom labels/factors still use `serene_custom_moods_v*`/`serene_custom_factors` in
  localStorage. They can contain user-authored words; they are not currently in the encrypted sync
  bridge.
- `sessionStorage` holds only transient in-progress meal/workout payloads and a pending email.
  Local account metadata (name/email/account id) is stored outside the encrypted vault by the legacy
  local-auth flow; it is not journal content.
- The live write bridge re-encrypts the whole changed collection on a write. This is correct but can
  create extra revisions.

## Recovery and key-handling verification

### Recovery key

- Format `PBJ1-<43 base64url chars>-<8 hex checksum>`: **verified**.
- 32 random bytes (256 bits) from `crypto.getRandomValues`: **verified**; tests also check
  uniqueness across generated keys.
- SHA-256 checksum over the body: **verified**; a mistyped or truncated key fails before decryption.
- Normalisation: surrounding whitespace and internal grouping are accepted; the body is
  case-sensitive. Uppercase body characters are rejected rather than silently converted.
- Invalid characters: rejected.
- Truncation: rejected by checksum/format.
- Wrong but checksum-valid key: format/checksum passes, then AES-GCM unwrap fails authentication.
  **Important:** checksum validation is only an early typo check; cryptographic authentication is
  the AES-GCM tag/AAD check.
- A recovery key alone can unlock the wrapped DEK on a new device. The server never receives it.

### Optional passphrase

- Cryptographically a genuinely independent route: PBKDF2-SHA256, 600,000 iterations, random 16-byte
  salt, wrapping the same DEK under a separate `passphrase` AAD. It does not depend on the recovery
  key or the account password.
- Tested for independent unlock and for failure with a wrong passphrase. It remains optional and
  explicit; losing both the recovery key and the passphrase makes the synced copy unrecoverable.
- **UI gap:** the Settings panel has an “unlock with passphrase” input, but there is no UI action to
  *add* a passphrase. `setup()` is called without one and `addPassphrase()` has no caller outside the
  service. Until that action exists, ordinary users have no passphrase route; only a recovery key.
- Rotation requires the recovery key (not merely the passphrase), because it must create a new
  recovery wrap for the new version. A passphrase wrap from the previous version does not open the
  new version; unlock now fails closed and asks for the recovery key rather than reporting ready.

### Account scenarios

| Scenario | Result | Evidence/limit |
| --- | --- | --- |
| Normal unlock with correct recovery key | Pass locally | crypto/keyring tests |
| Wrong valid key | Fails closed | AES-GCM authentication test |
| Tampered ciphertext / wrong AAD | Fails closed | crypto tests |
| Second device / cleared storage | Intended flow exists, **not run end-to-end** | new device can fetch wraps and unlock; no real second browser |
| Logout and re-login | Pass locally in the disposable local account | settings/lock/sign-in returned to the app; sync remained `unavailable` because legacy auth has no Supabase session |
| Hosted password reset | **Not tested** | requires hosted auth and a real account |
| Existing device after password reset | **Limitation:** the app asks for the old *journal* password to open the local vault. A user who has forgotten it cannot reach Settings to use a recovery key on that device. A clean browser/new device with the recovery key is the intended route. | Not changed in this pass; would require a separate “recover into a fresh local vault” flow |
| Account deletion | Server-side cascade + local cache clearing is implemented; **not run** against a database | migration and deletion tests only |

## Rotation

Implemented as **new DEK under the same recovery key**, not a same-DEK rewrap:

1. Pull remote records first.
2. Verify the supplied recovery key against the current recovery wrap.
3. If any record is still on an older version, finish converting to the current version instead of
   creating another version.
4. Otherwise create key version `max(versions)+1`, wrap it with the same recovery key, publish the new
   wrap/device row, and keep old wraps and old ciphertext.
5. Convert records one at a time. Each record is decrypted with its own version and queued under the
   new version. A failed decrypt/encrypt is reported and does not block the rest.
6. Resume is idempotent: already-converted records are skipped; old-version records are found on the
   next run.

Tested in `tests/sync-rotation.test.ts` (18 checks): mixed versions, interruption/resume, already
converted records, decrypt failure, encrypt failure, no-op, and queue failure. Not tested: a real
server interruption, concurrent writes during rotation, two devices rotating at once, deleting old
wraps after verification, and an offline old device writing a record under the old version after
rotation. Those remain production limitations.

Old wraps are intentionally retained. Deleting them is a later cleanup step and requires a verified
“no records remain on this version” check; no such deletion is implemented.

## Migration safety

- The planner is deterministic, preserves original local data, reports malformed and duplicate
  items, uses a resume set, and verifies the encrypted upload before reporting success.
- `npm run sync:migration:test` passes 25/25 locally.
- The migration has **not** been applied to a database, and no real records have been migrated.
- `vault_records` is not dropped by the down migration; only the three new tables are removed.
- Backups must include `vault_key_wraps`; restoring only ciphertext cannot restore access.

## Server and RLS audit

- Pull/push/keyring routes require a signed-in session and derive the owner from the session.
- A body `user_id`/`userId` is rejected by `validatePushPayload`.
- Writes use the user's Supabase access token, not the service-role key; RLS is the final boundary.
- Push validates opaque envelopes, operation/record limits, key version and PBKDF2 metadata.
- Optimistic concurrency uses `baseRevision`; deletions are tombstones; the operation ledger makes
  retries idempotent and now rejects a mismatched record tuple.
- Keyring writes require a recovery wrap and cannot be saved without one.
- **Unverified:** actual RLS with two accounts, cross-account keyring access, signed-out 401 and
  foreign-Origin 403. These require a disposable Supabase project and are listed in the plan below.

## Browser verification (local-only)

A local-only server was run with legacy password auth and disposable data under
`/tmp/pbj-stage85-browser-data`; no hosted account or hosted data was used.

- Created a disposable local account (`stage85.browser.20261117@example.com`, synthetic password).
- Reached onboarding verification, entered the app and opened `#/settings`.
- The Encrypted sync panel rendered: explanation, recovery-key warning, status, account/data
  controls and the Terms/privacy sections.
- Status showed `unavailable` with the corrected explanation. This is expected: legacy local auth has
  no Supabase session, so `/api/sync` returns 503. It is **not** evidence that sync works in local
  mode, and local mode cannot exercise setup/migration/rotation.
- Lock & sign out returned to the sign-in screen; signing back in with the disposable local account
  returned to the app. The vault unlock error for `__adopted` no longer appeared.
- Nutrition loaded with the default goal and the encrypted health-settings path; no page error was
  reported. The calorie-settings panel itself was not fully clicked through.
- No screenshot was captured and the panel was not tested at multiple viewport sizes.

## Required live integration plan (not executed)

Use a disposable Supabase project and two disposable accounts; do not touch hosted production.

1. Apply `supabase/migrations/20261117000100_personal_data_sync.sql` to the disposable project.
   Inspect all three tables, policies and grants. Run the down migration and confirm only the new
   tables disappear.
2. Start the app against the disposable project with a non-production build. Confirm signed-out
   `/api/sync/pull|push|keyring` returns 401 and a foreign-Origin mutation returns 403.
3. Account A: enable sync, record the recovery key, create a task and a journal entry, sync, reload,
   lock, unlock, verify both records.
4. Account A second browser profile: sign in, unlock with the recovery key, verify the same records,
   edit one, sync, return to the first profile and verify the revision.
5. Account B: verify pull returns no A records, keyring returns no A wraps, and B cannot update or
   delete A's rows by record id.
6. Stop the network, edit offline, reconnect, verify one queued upload; retry the same push request
   and verify one revision.
7. Edit the same record in both profiles; verify a conflict is preserved and both resolutions work.
8. Delete a record in one profile; verify the tombstone prevents a stale profile from resurrecting it.
9. Run rotation; interrupt the browser mid-conversion; resume; verify mixed versions remain readable
   and a completed conversion leaves no old-version records. Confirm old wraps are not deleted.
10. Wrong key, wrong passphrase, tampered ciphertext and a moved record must all fail closed.
11. Delete account A on the disposable project; verify records, wraps, devices and operation rows are
    gone, and the local encrypted cache is cleared.
12. Inspect browser console/network for plaintext, keys, unexpected third-party calls and content
    types.

## Remaining blockers

- Hosted migration/RLS/two-account/cross-device verification requires owner approval and a disposable
  Supabase project.
- Hosted password-reset recovery and real second-device restore were not tested.
- Device revocation is metadata/account deletion only; cryptographic revocation needs rotation and
  wrap cleanup, which is not implemented.
- Recovery-key replacement/revocation is not implemented. The schema has one recovery wrap per
  version; a safe atomic replacement flow is still required.
- The optional passphrase has no “add passphrase” UI, so it is not a user-reachable recovery route in
  this build.
- Offline old devices can write old-version records after rotation; they remain readable, but a later
  conversion pass is required.
- Custom mood labels and theme/UI preferences remain outside the encrypted sync bridge.
- The browser panel was only checked in legacy local mode; setup/rotation/conflict UI still needs a
  Supabase-backed preview test.
