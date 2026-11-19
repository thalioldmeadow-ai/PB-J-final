# Personal-data architecture (Stage 8.5)

## Goal

Personal content is encrypted on the device before it leaves the browser. Supabase is the
persistent source of truth for **ciphertext**, while the browser keeps an encrypted local cache and
a pending-operation queue so the app still works offline. The server and database never receive a
plaintext personal record or an unwrapped data key.

## Data covered

The sync bridge can carry every collection in `src/lib/storage.ts`:

- journals, journal entries, passwords and lists
- tasks, routines, challenges, goals and active challenges
- mood, cycle, sleep, activity and health logs
- meals, recipes, workouts and nutrition data
- budgets and transactions
- AI conversations, messages, memory, actions and credits shown in the vault
- settings and other room data stored in the encrypted vault

Existing account and billing data (profile, wallet, credits, subscription, usage, audit) is not
personal journal content. It stays in its current server-owned tables and is exported by the
existing account export. Stage 8.5 does not move it into `vault_records`.

## Trust boundaries

| Boundary | What it can see | What it cannot see |
| --- | --- | --- |
| Browser after unlock | Plaintext collections and the in-memory DEK | Other users' data |
| Browser at rest | Encrypted localStorage vault (password-derived key) and encrypted IndexedDB sync cache | The sync DEK; it is never persisted |
| Same-origin API | Session identity, routing metadata and AES-GCM envelopes | Plaintext, DEK, recovery key, passphrase |
| Supabase (`vault_records`, `vault_key_wraps`, `vault_devices`, `vault_sync_operations`) | Ciphertext, revisions, tombstones, wrapped keys, device labels, operation ids | Plaintext and unwrapped keys |
| Host operator with database access | The same ciphertext and metadata as Supabase | Plaintext and unwrapped keys |

Metadata is deliberately small: owner (`user_id`), collection name, record id, revision, client
timestamp, deletion timestamp, key version, and a routing/idempotency ledger. No record titles,
entry text, email content, IP addresses or device fingerprints are added.

## Write path

1. The user changes a collection through `src/lib/storage.ts`.
2. The collection is re-encrypted with the existing password-derived local vault key in
   localStorage, exactly as before.
3. `storage` emits `serene-storage-write` with the collection and values.
4. If encrypted sync is unlocked, `src/sync/service.ts` encrypts each item with the **separate**
   random sync DEK and a record-specific AAD, then queues it in IndexedDB.
5. The sync engine pushes queued operations to `POST /api/sync/push`.
6. The server derives the owner from the signed-in session, writes through the user's Supabase access
   token so RLS applies, and stores only the envelope and routing metadata.

## Read path

1. `GET /api/sync/pull` returns the user's ciphertext records through RLS.
2. The engine merges them into its local cache, preserving local dirty records and conflicts.
3. After a successful sync, the service decrypts non-dirty records on the device and merges them into
   the local collections. Remote tombstones remove the corresponding local item.
4. A record that cannot be decrypted (wrong key version, tampering, or a different user) is left in
   the encrypted cache and is never partially rendered or exported.

## Account and device model

- Supabase Auth is the identity provider. The HttpOnly session cookie is the only browser credential.
- The browser never receives a Supabase access or refresh token, so sync requests go through the
  same-origin API, not directly to Supabase.
- The API uses the user's Supabase access token for sync reads/writes. It does **not** use the
  service-role key for these routes, so RLS remains the final ownership check.
- The service-role client remains server-only for jobs that already require it.
- `vault_key_wraps` and `vault_devices` are owner-scoped by RLS and cascade on account deletion.
- Each sync request carries the sending device id. Pull and push require an enrolment that is not
  revoked; the keyring publish refuses a revoked device, so it cannot re-register itself. Revocation
  keeps the row (with `revoked_at`) and never deletes records, wraps or other devices. It cannot
  erase ciphertext or keys the device already downloaded, and it does not end that device's account
  session — see `docs/encryption-and-key-management.md` for the exact guarantee.

## Failure and deletion behaviour

- Offline: writes stay queued in IndexedDB; nothing is dropped.
- Upload failure: the operation keeps its operation id and is retried.
- Conflict: both versions are retained; the engine does not overwrite silently.
- Logout/lock: the DEK leaves memory, the encrypted cache remains.
- Account deletion: existing server cascade removes `vault_records`; the new tables reference
  `auth.users` with `on delete cascade`, so wraps, devices and the operation ledger are removed too.
  The client clears the encrypted IndexedDB cache after a successful server deletion.

## Known limits

This stage was built and tested locally. It has **not** been deployed, the migration has **not** been
applied to a hosted Supabase project, and no real user data has been migrated. Those steps require
owner approval. See `docs/deployment-readiness-8.5.md`.
