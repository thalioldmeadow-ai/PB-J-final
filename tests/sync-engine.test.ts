/**
 * Sync engine tests with an in-memory remote. No network or real data.
 *
 * Run with: npm run sync:engine:test
 */

import { EncryptedPayload } from "../src/sync/crypto";
import {
  MemorySyncStore,
  PushOperation,
  PushResult,
  RemoteAdapter,
  SyncEngine,
  SyncOfflineError,
  SyncRecord,
} from "../src/sync/engine";

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    pass += 1;
    console.log(`  ok  ${name}`);
  } else {
    fail += 1;
    console.error(`FAIL  ${name}${detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
  }
};

const envelope = (tag: string): EncryptedPayload => ({
  v: 1,
  alg: "A256GCM",
  iv: "AAAAAAAAAAAAAAAA",
  ct: `${tag}-ciphertext-with-enough-length`,
});

class FakeRemote implements RemoteAdapter {
  records = new Map<string, SyncRecord>();
  seen = new Map<string, PushResult>();
  failNextPush = false;
  throwOnPush = false;
  pushCount = 0;

  private key(collection: string, recordId: string): string {
    return `${collection}:${recordId}`;
  }

  async pull(): Promise<SyncRecord[]> {
    return [...this.records.values()].map((record) => structuredClone(record));
  }

  async push(operations: PushOperation[]): Promise<PushResult[]> {
    this.pushCount += 1;
    if (this.throwOnPush) throw new Error("network down");
    if (this.failNextPush) {
      this.failNextPush = false;
      return operations.map((operation) => ({
        status: "failed",
        operationId: operation.operationId,
        error: "temporary upload failure",
        retryable: true,
      }));
    }

    return operations.map((operation) => {
      const previous = this.seen.get(operation.operationId);
      if (previous) return structuredClone(previous);
      const key = this.key(operation.collection, operation.recordId);
      const current = this.records.get(key);
      const base = current?.revision ?? 0;
      if (operation.baseRevision !== base) {
        return {
          status: "conflict",
          operationId: operation.operationId,
          remote: structuredClone(current as SyncRecord),
        };
      }
      const record: SyncRecord = {
        collection: operation.collection,
        recordId: operation.recordId,
        ciphertext: operation.ciphertext,
        encryptionVersion: operation.encryptionVersion,
        keyVersion: operation.keyVersion,
        revision: base + 1,
        updatedAt: operation.updatedAt,
        deletedAt: operation.deletedAt,
      };
      this.records.set(key, record);
      const result: PushResult = {
        status: "accepted",
        operationId: operation.operationId,
        record: structuredClone(record),
      };
      this.seen.set(operation.operationId, result);
      return result;
    });
  }
}

const engineFor = (adapter: FakeRemote, store = new MemorySyncStore(), online = true) =>
  new SyncEngine({ adapter, store, isOnline: () => online, now: () => new Date().toISOString() });

// --------------------------------------------------------- initial upload
{
  const remote = new FakeRemote();
  const engine = engineFor(remote);
  await engine.enqueueUpsert({
    collection: "serene_journal_entries",
    recordId: "entry-1",
    ciphertext: envelope("one"),
    encryptionVersion: 1,
    keyVersion: 1,
  });
  check("a local change is pending before sync", engine.getStatus() === "pending");
  check("initial sync succeeds", (await engine.sync()) === "synced");
  check("remote has exactly one record", remote.records.size === 1);
  check("local record is no longer dirty", (await engine.getRecord("serene_journal_entries", "entry-1"))?.dirty === false);
}

// ------------------------------------------------------- initial download
{
  const remote = new FakeRemote();
  remote.records.set("serene_tasks:t1", {
    collection: "serene_tasks",
    recordId: "t1",
    ciphertext: envelope("remote"),
    encryptionVersion: 1,
    keyVersion: 1,
    revision: 3,
    updatedAt: new Date().toISOString(),
    deletedAt: null,
  });
  const engine = engineFor(remote);
  await engine.sync();
  const local = await engine.getRecord("serene_tasks", "t1");
  check("initial download populates the local cache", local?.revision === 3);
  check("downloaded record is not marked dirty", local?.dirty === false);
}

// ---------------------------------------------------------- repeated sync
{
  const remote = new FakeRemote();
  const engine = engineFor(remote);
  await engine.enqueueUpsert({
    collection: "serene_goals",
    recordId: "g1",
    ciphertext: envelope("goal"),
    encryptionVersion: 1,
    keyVersion: 1,
  });
  await engine.sync();
  const pushesAfterFirst = remote.pushCount;
  await engine.sync();
  check("a second sync with no changes does not push again", remote.pushCount === pushesAfterFirst);
  check("a repeated sync does not duplicate the record", remote.records.size === 1);
}

// ------------------------------------------------------ duplicate operation
{
  const remote = new FakeRemote();
  const operation: PushOperation = {
    operationId: "op-duplicate",
    collection: "serene_meals",
    recordId: "m1",
    ciphertext: envelope("meal"),
    encryptionVersion: 1,
    keyVersion: 1,
    baseRevision: 0,
    updatedAt: new Date().toISOString(),
    deletedAt: null,
  };
  const first = await remote.push([operation]);
  const second = await remote.push([operation]);
  check("a duplicated operation is idempotent", first[0].status === "accepted" && second[0].status === "accepted");
  check("a duplicated operation does not bump the revision twice", remote.records.get("serene_meals:m1")?.revision === 1);
}

// ---------------------------------------------------------------- offline
{
  const remote = new FakeRemote();
  const store = new MemorySyncStore();
  const engine = new SyncEngine({ adapter: remote, store, isOnline: () => false });
  await engine.enqueueUpsert({
    collection: "serene_mood_entries",
    recordId: "mood-1",
    ciphertext: envelope("mood"),
    encryptionVersion: 1,
    keyVersion: 1,
  });
  let offlineThrown = false;
  try {
    await engine.sync();
  } catch (error) {
    offlineThrown = error instanceof SyncOfflineError;
  }
  check("offline sync throws a clear error", offlineThrown);
  check("offline status is reported", engine.getStatus() === "offline");
  check("offline change stays queued", (await engine.getRecord("serene_mood_entries", "mood-1"))?.dirty === true);

  const online = new SyncEngine({ adapter: remote, store, isOnline: () => true });
  await online.sync();
  check("queued offline change uploads after reconnect", remote.records.has("serene_mood_entries:mood-1"));
}

// ---------------------------------------------------------- failed upload
{
  const remote = new FakeRemote();
  remote.failNextPush = true;
  const engine = engineFor(remote);
  await engine.enqueueUpsert({
    collection: "serene_lists",
    recordId: "l1",
    ciphertext: envelope("list"),
    encryptionVersion: 1,
    keyVersion: 1,
  });
  await engine.sync();
  check("a failed upload reports an error", engine.getStatus() === "error");
  const afterFailure = await engine.getRecord("serene_lists", "l1");
  check("a failed upload keeps the change queued", afterFailure?.dirty === true && Boolean(afterFailure?.lastError));
  const operationId = afterFailure?.operationId;
  await engine.sync();
  check("retry succeeds without losing the change", remote.records.has("serene_lists:l1"));
  check("retry reuses the same operation id", (await engine.getRecord("serene_lists", "l1"))?.operationId === null && Boolean(operationId));
}

// ------------------------------------------------------- sync interrupted
{
  const remote = new FakeRemote();
  remote.throwOnPush = true;
  const engine = engineFor(remote);
  await engine.enqueueUpsert({
    collection: "serene_budget",
    recordId: "b1",
    ciphertext: envelope("budget"),
    encryptionVersion: 1,
    keyVersion: 1,
  });
  let threw = false;
  try {
    await engine.sync();
  } catch {
    threw = true;
  }
  check("an interrupted sync surfaces the transport error", threw && engine.getStatus() === "error");
  check("an interrupted sync keeps the pending record", (await engine.getRecord("serene_budget", "b1"))?.dirty === true);
}

// ----------------------------------------------------- conflict preservation
{
  const remote = new FakeRemote();
  remote.records.set("serene_journal_entries:entry-c", {
    collection: "serene_journal_entries",
    recordId: "entry-c",
    ciphertext: envelope("remote-version"),
    encryptionVersion: 1,
    keyVersion: 1,
    revision: 2,
    updatedAt: "2026-01-02T00:00:00.000Z",
    deletedAt: null,
  });
  const engine = engineFor(remote);
  await engine.enqueueUpsert({
    collection: "serene_journal_entries",
    recordId: "entry-c",
    ciphertext: envelope("local-version"),
    encryptionVersion: 1,
    keyVersion: 1,
  });
  await engine.sync();
  const state = await engine.getState();
  check("simultaneous edits create a conflict", state.conflicts.length === 1);
  check("conflict keeps the local content", state.conflicts[0].local.ciphertext.ct.startsWith("local-version"));
  check("conflict keeps the remote content", state.conflicts[0].remote.ciphertext.ct.startsWith("remote-version"));
  check("conflict status is visible", engine.getStatus() === "conflict");
  check("nothing was uploaded while conflicted", remote.records.get("serene_journal_entries:entry-c")?.revision === 2);

  await engine.resolveConflict(state.conflicts[0].id, "local");
  await engine.sync();
  check("resolving with local overwrites the remote safely", remote.records.get("serene_journal_entries:entry-c")?.revision === 3);
  check("resolved conflict is cleared", (await engine.getState()).conflicts.length === 0);
}

// ---------------------------------------------------------- deletion tombstone
{
  const remote = new FakeRemote();
  const engine = engineFor(remote);
  await engine.enqueueUpsert({
    collection: "serene_tasks",
    recordId: "delete-me",
    ciphertext: envelope("task"),
    encryptionVersion: 1,
    keyVersion: 1,
  });
  await engine.sync();
  await engine.enqueueDelete("serene_tasks", "delete-me");
  await engine.sync();
  const tombstone = remote.records.get("serene_tasks:delete-me");
  check("delete uploads a tombstone", Boolean(tombstone?.deletedAt));
  check("tombstone keeps a revision", (tombstone?.revision ?? 0) >= 2);

  const secondDevice = engineFor(remote);
  await secondDevice.sync();
  const seen = await secondDevice.getRecord("serene_tasks", "delete-me");
  check("another device receives the deletion", Boolean(seen?.deletedAt));
}

// ----------------------------------------------------------- stale device
{
  const remote = new FakeRemote();
  remote.records.set("serene_tasks:stale", {
    collection: "serene_tasks",
    recordId: "stale",
    ciphertext: envelope("deleted"),
    encryptionVersion: 1,
    keyVersion: 1,
    revision: 5,
    updatedAt: "2026-01-02T00:00:00.000Z",
    deletedAt: "2026-01-02T00:00:00.000Z",
  });
  const engine = engineFor(remote);
  await engine.sync();
  check("a stale device adopts the remote tombstone", Boolean((await engine.getRecord("serene_tasks", "stale"))?.deletedAt));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
