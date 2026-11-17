# Local-data migration (Stage 8.5)

## What is migrated

Every unlocked collection in `src/lib/storage.ts` is available through `storage.allCollections()` and
can be encrypted into the sync queue. This includes journals, tasks, routines, goals, mood, cycle,
health, water, nutrition, workouts, meals, sleep, budgets, transactions, AI conversations/memory,
settings and other room data.

The migration does **not** delete or modify the original encrypted localStorage collections. They stay
in place until the user has verified the sync and chosen to rely on it.

## Planning

`planLegacyMigration(collections, completedRecordIds)` in `src/sync/migration.ts`:

- requires every legacy value to be an array; anything else is reported as `malformed` and skipped;
- skips empty collections;
- if every item has a non-empty string `id`, creates one record per item;
- otherwise creates one record for the whole collection with id `<collection>:legacy`;
- sanitises ids to letters, digits, `.`, `_`, `:`, `@` and `-`, capped at 180 characters;
- records duplicate ids as malformed instead of overwriting;
- uses deterministic ids, so re-running does not duplicate records;
- accepts a set of completed ids and skips them on resume.

## Running it

In the app: **Settings → Encrypted sync → Enable encrypted sync**, save the one-time recovery key, then
**Encrypt existing data**.

The service:

1. plans the collections;
2. encrypts each item with the sync DEK and record AAD;
3. queues each record with a fresh operation id;
4. syncs;
5. re-reads the engine state and counts a record as verified only when it exists and is no longer
   dirty;
6. returns a report with discovered, encrypted, uploaded, verified, skipped, malformed and error
   counts.

`completed` is true only when every planned record was encrypted, uploaded and verified and there
were no errors.

## Idempotency and resume

- Re-running the plan produces the same record ids.
- The engine upserts by `(collection, recordId)`, so an interrupted run does not create duplicate
  rows.
- The server's `vault_sync_operations` ledger makes a retried HTTP operation idempotent.
- A record that fails encryption or upload stays queued or is reported; it is never marked complete.
- Malformed legacy values are reported and left untouched for manual repair.

## Failure handling

| Failure | Behaviour |
| --- | --- |
| Legacy value is not an array | Reported as malformed; no upload; original untouched |
| Duplicate id in a collection | Reported as malformed; no silent overwrite |
| Encryption throws | Reported per record; other records continue |
| Upload fails/offline | Record remains dirty and queued; report is not complete |
| Verification fails | Counted separately; report is not complete |
| Pull conflict | Preserved as a conflict; migration does not overwrite either version |
| Browser closes mid-run | Local queue persists in IndexedDB; rerun is idempotent |

## Verification before relying on sync

1. Save the recovery key offline.
2. Run the migration and confirm the report says every record was verified.
3. Unlock a second browser profile with the recovery key.
4. Confirm a journal entry, a task and a settings value appear.
5. Edit on one device, sync both, and confirm the change appears without duplication.
6. Delete an item, sync, and confirm it stays deleted on the other device.

Steps 3–6 require a deployed or local Supabase environment and have **not** been run in this stage.

## Rollback

- The original localStorage vault is untouched, so the user can keep using it if sync is abandoned.
- Do not drop `vault_sync_operations` while retries are pending; duplicates could be applied.
- The SQL rollback is `supabase/rollback/20261117000100_personal_data_sync.down.sql`.
- Rolling back deletes wrapped keys and device rows. Export them first if a later re-enable must reuse
  the same DEK; otherwise the synced ciphertext becomes unreadable.

## Known limits

- Migration is triggered per device from Settings; there is no unattended background import.
- The current migration creates one record per item but the live write bridge re-encrypts the whole
  changed collection; this is correct but can create more revisions than strictly necessary.
- No migration has been run against real user data.
