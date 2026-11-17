/**
 * Retry-safe synchronisation engine.
 *
 * Records are already encrypted envelopes; this module never sees plaintext.
 * It keeps a local cache plus a pending queue, pulls remote changes, pushes
 * dirty records with an optimistic base revision, and preserves both versions
 * in a conflict record instead of overwriting user content.
 */

import type { EncryptedPayload } from "./crypto";

export type SyncStatus =
  | "synced"
  | "syncing"
  | "offline"
  | "pending"
  | "error"
  | "conflict"
  | "encryption_setup_required";

export interface SyncRecord {
  collection: string;
  recordId: string;
  ciphertext: EncryptedPayload;
  encryptionVersion: number;
  keyVersion: number;
  revision: number;
  updatedAt: string;
  deletedAt: string | null;
}

export interface LocalRecord extends SyncRecord {
  dirty: boolean;
  baseRevision: number;
  operationId: string | null;
  lastError: string | null;
}

export interface Conflict {
  id: string;
  collection: string;
  recordId: string;
  local: LocalRecord;
  remote: SyncRecord;
  detectedAt: string;
}

export interface SyncState {
  records: LocalRecord[];
  conflicts: Conflict[];
  cursor: string | null;
  lastSyncAt: string | null;
}

export interface PushOperation {
  operationId: string;
  collection: string;
  recordId: string;
  ciphertext: EncryptedPayload;
  encryptionVersion: number;
  keyVersion: number;
  baseRevision: number;
  updatedAt: string;
  deletedAt: string | null;
}

export type PushResult =
  | { status: "accepted"; operationId: string; record: SyncRecord }
  | { status: "conflict"; operationId: string; remote: SyncRecord }
  | { status: "failed"; operationId: string; error: string; retryable: boolean };

export interface RemoteAdapter {
  pull(since: string | null): Promise<SyncRecord[]>;
  push(operations: PushOperation[]): Promise<PushResult[]>;
}

export interface LocalStateStore {
  load(): Promise<SyncState>;
  save(state: SyncState): Promise<void>;
}

export class SyncOfflineError extends Error {
  constructor() {
    super("Offline: changes stay queued until connectivity returns");
    this.name = "SyncOfflineError";
  }
}

export const emptySyncState = (): SyncState => ({
  records: [],
  conflicts: [],
  cursor: null,
  lastSyncAt: null,
});

export class MemorySyncStore implements LocalStateStore {
  constructor(private state: SyncState = emptySyncState()) {}
  async load(): Promise<SyncState> {
    return structuredClone(this.state);
  }
  async save(state: SyncState): Promise<void> {
    this.state = structuredClone(state);
  }
  snapshot(): SyncState {
    return structuredClone(this.state);
  }
}

export const newOperationId = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

const conflictId = (collection: string, recordId: string, revision: number): string =>
  `${collection}:${recordId}:${revision}`;

export class SyncEngine {
  private state: SyncState = emptySyncState();
  private loaded = false;
  private status: SyncStatus = "pending";
  private listeners = new Set<(status: SyncStatus) => void>();

  constructor(
    private readonly options: {
      adapter: RemoteAdapter;
      store: LocalStateStore;
      now?: () => string;
      isOnline?: () => boolean;
    },
  ) {}

  private now(): string {
    return (this.options.now ?? (() => new Date().toISOString()))();
  }

  private setStatus(status: SyncStatus): void {
    this.status = status;
    this.listeners.forEach((listener) => listener(status));
  }

  getStatus(): SyncStatus {
    return this.status;
  }

  subscribeStatus(listener: (status: SyncStatus) => void): () => void {
    this.listeners.add(listener);
    listener(this.status);
    return () => this.listeners.delete(listener);
  }

  private async hydrate(): Promise<void> {
    if (this.loaded) return;
    this.state = await this.options.store.load();
    this.loaded = true;
    this.recomputeStatus();
  }

  private async persist(): Promise<void> {
    await this.options.store.save(this.state);
  }

  private recomputeStatus(): void {
    if (this.state.conflicts.length > 0) this.setStatus("conflict");
    else if (this.state.records.some((record) => record.dirty)) this.setStatus("pending");
    else this.setStatus("synced");
  }

  async getState(): Promise<SyncState> {
    await this.hydrate();
    return structuredClone(this.state);
  }

  async getRecord(collection: string, recordId: string): Promise<LocalRecord | null> {
    await this.hydrate();
    return structuredClone(
      this.state.records.find((record) => record.collection === collection && record.recordId === recordId) ??
        null,
    );
  }

  /** Called after a local write has been encrypted with the user's DEK. */
  async enqueueUpsert(input: {
    collection: string;
    recordId: string;
    ciphertext: EncryptedPayload;
    encryptionVersion: number;
    keyVersion: number;
    updatedAt?: string;
    deletedAt?: string | null;
  }): Promise<LocalRecord> {
    await this.hydrate();
    const existing = this.state.records.find(
      (record) => record.collection === input.collection && record.recordId === input.recordId,
    );
    const record: LocalRecord = {
      collection: input.collection,
      recordId: input.recordId,
      ciphertext: input.ciphertext,
      encryptionVersion: input.encryptionVersion,
      keyVersion: input.keyVersion,
      revision: existing?.revision ?? 0,
      baseRevision: existing?.revision ?? 0,
      updatedAt: input.updatedAt ?? this.now(),
      deletedAt: input.deletedAt ?? null,
      dirty: true,
      operationId: newOperationId(),
      lastError: null,
    };
    this.state.records = [
      ...this.state.records.filter(
        (entry) => !(entry.collection === record.collection && entry.recordId === record.recordId),
      ),
      record,
    ];
    await this.persist();
    this.recomputeStatus();
    return structuredClone(record);
  }

  async enqueueDelete(collection: string, recordId: string): Promise<LocalRecord> {
    const existing = await this.getRecord(collection, recordId);
    if (!existing) throw new Error("Record not found in the local cache");
    return this.enqueueUpsert({
      collection,
      recordId,
      ciphertext: existing.ciphertext,
      encryptionVersion: existing.encryptionVersion,
      keyVersion: existing.keyVersion,
      deletedAt: this.now(),
    });
  }

  /**
   * Pull, merge, push. Safe to retry: pending operations keep their operation
   * id, so a transport retry cannot create duplicate records.
   */
  async sync(): Promise<SyncStatus> {
    await this.hydrate();
    if (this.options.isOnline && !this.options.isOnline()) {
      this.setStatus("offline");
      throw new SyncOfflineError();
    }
    this.setStatus("syncing");
    try {
      const remote = await this.options.adapter.pull(this.state.cursor);
      for (const incoming of remote) {
        const index = this.state.records.findIndex(
          (record) => record.collection === incoming.collection && record.recordId === incoming.recordId,
        );
        const local = index >= 0 ? this.state.records[index] : null;
        if (local?.dirty) {
          // Never replace an unsent local edit with a remote row. If the server
          // moved ahead, preserve both and surface a conflict; otherwise keep
          // the pending local operation for the push phase.
          if (incoming.revision > local.revision) {
            const id = conflictId(incoming.collection, incoming.recordId, incoming.revision);
            if (!this.state.conflicts.some((conflict) => conflict.id === id)) {
              this.state.conflicts.push({
                id,
                collection: incoming.collection,
                recordId: incoming.recordId,
                local: structuredClone(local),
                remote: structuredClone(incoming),
                detectedAt: this.now(),
              });
            }
          }
          continue;
        }
        if (this.state.conflicts.some((conflict) => conflict.recordId === incoming.recordId)) continue;
        const merged: LocalRecord = {
          ...incoming,
          dirty: false,
          baseRevision: incoming.revision,
          operationId: null,
          lastError: null,
        };
        if (index >= 0) this.state.records[index] = merged;
        else this.state.records.push(merged);
      }

      const conflicted = new Set(this.state.conflicts.map((conflict) => `${conflict.collection}:${conflict.recordId}`));
      const pending = this.state.records.filter(
        (record) => record.dirty && !conflicted.has(`${record.collection}:${record.recordId}`),
      );

      if (pending.length > 0) {
        const results = await this.options.adapter.push(
          pending.map((record) => ({
            operationId: record.operationId as string,
            collection: record.collection,
            recordId: record.recordId,
            ciphertext: record.ciphertext,
            encryptionVersion: record.encryptionVersion,
            keyVersion: record.keyVersion,
            baseRevision: record.baseRevision,
            updatedAt: record.updatedAt,
            deletedAt: record.deletedAt,
          })),
        );
        for (const result of results) {
          const local = this.state.records.find(
            (record) => record.dirty && record.operationId === result.operationId,
          );
          if (!local) continue;
          if (result.status === "accepted") {
            Object.assign(local, {
              ...result.record,
              dirty: false,
              baseRevision: result.record.revision,
              operationId: null,
              lastError: null,
            });
          } else if (result.status === "conflict") {
            const id = conflictId(local.collection, local.recordId, result.remote.revision);
            if (!this.state.conflicts.some((conflict) => conflict.id === id)) {
              this.state.conflicts.push({
                id,
                collection: local.collection,
                recordId: local.recordId,
                local: structuredClone(local),
                remote: structuredClone(result.remote),
                detectedAt: this.now(),
              });
            }
          } else {
            local.lastError = result.error;
          }
        }
      }

      const stillDirty = this.state.records.some((record) => record.dirty);
      this.state.lastSyncAt = stillDirty || this.state.conflicts.length > 0 ? this.state.lastSyncAt : this.now();
      this.state.cursor = this.now();
      await this.persist();
      this.recomputeStatus();
      if (this.state.records.some((record) => record.lastError)) this.setStatus("error");
      return this.status;
    } catch (error) {
      await this.persist();
      if (error instanceof SyncOfflineError) {
        this.setStatus("offline");
      } else {
        this.setStatus("error");
      }
      throw error;
    }
  }

  /**
   * Keep the local version: it is re-queued against the remote revision and the
   * next sync overwrites the remote copy deliberately. Remote means discard the
   * local conflicting edit and accept the server version.
   */
  async resolveConflict(id: string, choice: "local" | "remote"): Promise<void> {
    await this.hydrate();
    const conflict = this.state.conflicts.find((entry) => entry.id === id);
    if (!conflict) throw new Error("Conflict not found");
    const index = this.state.records.findIndex(
      (record) => record.collection === conflict.collection && record.recordId === conflict.recordId,
    );
    if (choice === "local") {
      const local = this.state.records[index] ?? conflict.local;
      this.state.records[index >= 0 ? index : this.state.records.length] = {
        ...local,
        revision: conflict.remote.revision,
        baseRevision: conflict.remote.revision,
        dirty: true,
        operationId: newOperationId(),
        lastError: null,
      };
    } else {
      const remote = conflict.remote;
      const merged: LocalRecord = {
        ...remote,
        dirty: false,
        baseRevision: remote.revision,
        operationId: null,
        lastError: null,
      };
      if (index >= 0) this.state.records[index] = merged;
      else this.state.records.push(merged);
    }
    this.state.conflicts = this.state.conflicts.filter((entry) => entry.id !== id);
    await this.persist();
    this.recomputeStatus();
  }
}
