# Data synchronisation (Stage 8.5)

## Components

| File | Responsibility |
| --- | --- |
| `src/sync/crypto.ts` | Versioned AES-GCM envelopes, AAD, key wrapping/rewrapping, recovery key |
| `src/sync/keyring.ts` | Create, unlock, add-passphrase and rotate keyrings |
| `src/sync/engine.ts` | Pull/merge/push, revisions, tombstones, conflicts, retry, status |
| `src/sync/idb.ts` | Encrypted IndexedDB cache and pending queue |
| `src/sync/http.ts` | Same-origin `/api/sync` adapter and keyring calls |
| `src/sync/protocol.ts` | Shared wire validation, row mapping, size limits |
| `src/sync/migration.ts` | Deterministic legacy-collection migration planning and reporting |
| `src/sync/rotation.ts` | Pure resumable per-record re-encryption for key rotation |
| `src/sync/service.ts` | Browser lifecycle, setup/unlock, storage bridge, export, migration |
| `server/sync.ts` | Authenticated pull/push/keyring routes using the user's token and RLS |

## Record model

```ts
{
  collection: string,
  recordId: string,
  ciphertext: { v: 1, alg: "A256GCM", iv: string, ct: string },
  encryptionVersion: 1,
  keyVersion: number,
  revision: number,
  updatedAt: string,
  deletedAt: string | null
}
```

- `revision` increments on every accepted write and is used for optimistic concurrency.
- A deletion is a **tombstone**: the row remains with `deleted_at` set and a higher revision, so a
  stale device cannot resurrect deleted content by pushing an old copy.
- `keyVersion` identifies which DEK encrypted the record. The server stores it inside the ciphertext
  JSON, so no schema change to `vault_records` was required.
- Records are per item when the local item has a stable `id`; a collection without ids is stored as
  one array record so settings-like data survives.

## Protocol

### `GET /api/sync/pull`

- Requires a signed-in Supabase session.
- Queries `vault_records` with the user's access token; RLS limits rows to the owner.
- Returns at most 1,000 records as `{ records }`.
- `Cache-Control: no-store`.

### `POST /api/sync/push`

Request:

```json
{ "operations": [ { "operationId": "...", "collection": "...", "recordId": "...",
  "ciphertext": { "v": 1, "alg": "A256GCM", "iv": "...", "ct": "...", "keyVersion": 1 },
  "encryptionVersion": 1, "keyVersion": 1, "baseRevision": 0,
  "updatedAt": "...", "deletedAt": null } ] }
```

- At most 50 operations and 2 MiB per batch; one record's ciphertext is capped at 96 KiB.
- A body containing `user_id`/`userId` is rejected; ownership comes from the session.
- Only opaque envelopes are accepted. Plaintext objects are rejected.
- `baseRevision` must match the stored revision. A mismatch returns `conflict` with the remote record.
- Accepted writes increment the revision. A duplicate `operationId` returns the already-saved record
  from `vault_sync_operations`, so a network retry cannot create a second revision.
- Individual operation failures return `failed` with `retryable`; one bad record does not discard the
  rest of the batch.

### Keyring

- `GET /api/sync/keyring` returns `{ wraps, devices }`.
- `POST /api/sync/keyring` upserts a recovery wrap and optional passphrase wrap plus a device row.
- The server validates envelope shape, key version and PBKDF2 metadata; it never accepts a recovery
  key, passphrase or plaintext DEK.
- A recovery wrap is mandatory, so a keyring cannot be saved in a state that immediately locks the
  user out.

## Engine behaviour

- **Initial sync:** pull first, then push local dirty records. A local record that exists remotely with
  a newer revision becomes a conflict rather than being overwritten.
- **Offline:** `sync()` throws `SyncOfflineError`; the local record stays dirty and queued.
- **Retry:** the same `operationId` is reused until acceptance. The server ledger makes retries
  idempotent.
- **Duplicate response:** if a push result is delivered twice, applying it twice is harmless.
- **Conflict:** the engine stores both `local` and `remote` under a conflict id. `resolveConflict(id,
  "local")` requeues the local value against the remote revision; `"remote"` discards the local edit.
  Neither choice is made automatically.
- **Tombstone/stale device:** a remote deletion is applied when the local copy is clean. If a stale
  device edits a deleted record, it gets a conflict and the deletion is preserved.
- **Status:** `synced`, `syncing`, `offline`, `pending`, `error`, `conflict`,
  `encryption_setup_required` at the engine level; the UI service exposes `setup_required`, `locked`,
  `ready`, `syncing`, `offline`, `error`, `unavailable`.

## Local cache

- Database: `pbj-encrypted-sync`, object store `state`, key `sync-state`.
- Contains records (ciphertext only), conflicts, cursor and last-sync time.
- Never contains the DEK, recovery key or passphrase.
- Locking drops the DEK from memory but leaves the cache and queue.
- Account deletion clears the cache after the server deletion succeeds.

## Tests

`npm run sync:test` runs five local suites with no network:

- crypto 38/38: round trip, wrong key, tamper, AAD mismatch, malformed envelopes, recovery key,
  wrong recovery key, checksum, a body ending in `-`, passphrase, additional wrap, rotation, wrapping.
- engine 31/31: initial upload/download, repeat sync, duplicate operation, offline queue, failed
  upload retry, interrupted sync, conflict preservation and both resolutions, tombstone, stale device.
- migration 25/25: planning, idempotent ids, resume, malformed data, encryption/upload/verification
  failure, original data untouched, completed retry.
- protocol 17/17: envelope-only payloads, owner-field rejection, size/id/version limits, object and
  text-column row mapping, malformed JSON rejection.
- rotation 18/18: mixed key versions, interruption/resume, skip converted records, decrypt/encrypt
  failure and no-op.

These are unit/behavioural tests with an in-memory remote, not a Supabase integration test.

## Not verified

- The routes have not been exercised against a hosted or local Supabase instance in this stage.
- The migration has not been applied; see `docs/deployment-readiness-8.5.md`.
- Two-account ownership isolation is enforced by RLS and session-derived ids but was not proven with a
  live database run in this stage.
- Key rotation is implemented and locally tested, but not exercised against a database or two real
  devices. Old wraps are retained; recovery-key replacement and wrap cleanup are not implemented.
