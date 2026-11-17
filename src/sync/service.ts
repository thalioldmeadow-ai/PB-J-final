/**
 * Browser orchestration for encrypted personal-data sync.
 *
 * The service keeps the DEK only in memory. IndexedDB holds ciphertext and the
 * pending queue. Nothing here writes the DEK, recovery key or passphrase to
 * localStorage, and locking the app drops the DEK while keeping the encrypted
 * cache available for the next unlock.
 */

import { RECORD_ID_PATTERN } from "./protocol";
import {
  decryptRecord,
  encryptRecord,
  recordAad,
} from "./crypto";
import {
  addPassphraseWrap,
  createUserKeyring,
  unlockWithPassphrase,
  unlockWithRecoveryKey,
  type KeyWrap,
} from "./keyring";
import {
  MemorySyncStore,
  SyncEngine,
  type SyncState,
  type SyncStatus,
} from "./engine";
import { IdbSyncStore, clearEncryptedSyncCache } from "./idb";
import { HttpSyncAdapter, fetchStoredKeyring, publishKeyring } from "./http";
import { planLegacyMigration, type MigrationReport } from "./migration";

export type SyncLifecycle =
  | "unavailable"
  | "setup_required"
  | "locked"
  | "ready"
  | "syncing"
  | "offline"
  | "pending"
  | "conflict"
  | "error";

const DEVICE_KEY = "serene.sync.device.v1";

const deviceId = (): string => {
  try {
    const existing = localStorage.getItem(DEVICE_KEY);
    if (existing && /^[A-Za-z0-9_-]{8,128}$/.test(existing)) return existing;
    const created = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    localStorage.setItem(DEVICE_KEY, created);
    return created;
  } catch {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  }
};

const safeRecordId = (value: string): string => {
  const cleaned = value.replace(/[^A-Za-z0-9_.:@-]/g, "_").slice(0, 190);
  return RECORD_ID_PATTERN.test(cleaned) ? cleaned : `r_${Date.now()}`;
};

export class PersonalSyncService {
  private userId: string | null = null;
  private dataKey: CryptoKey | null = null;
  private keyVersion = 1;
  private wraps: KeyWrap[] = [];
  private engine: SyncEngine | null = null;
  private store: IdbSyncStore | MemorySyncStore = new MemorySyncStore();
  private lifecycle: SyncLifecycle = "unavailable";
  private listeners = new Set<(status: SyncLifecycle) => void>();
  private knownIds = new Map<string, Set<string>>();
  private storageListening = false;
  private syncPromise: Promise<SyncStatus> | null = null;

  getStatus(): SyncLifecycle {
    return this.lifecycle;
  }

  isUnlocked(): boolean {
    return this.dataKey !== null && this.userId !== null;
  }

  subscribe(listener: (status: SyncLifecycle) => void): () => void {
    this.listeners.add(listener);
    listener(this.lifecycle);
    return () => this.listeners.delete(listener);
  }

  private setStatus(status: SyncLifecycle): void {
    this.lifecycle = status;
    this.listeners.forEach((listener) => listener(status));
  }

  private listenForLocalWrites(): void {
    if (this.storageListening || typeof window === "undefined") return;
    this.storageListening = true;
    window.addEventListener("serene-storage-write", ((event: CustomEvent<{ key: string; data: any[] }>) => {
      void this.captureLocalWrite(event.detail?.key, event.detail?.data);
    }) as EventListener);
  }

  async activate(userId: string): Promise<void> {
    this.userId = userId;
    this.dataKey = null;
    this.knownIds.clear();
    this.store = typeof indexedDB !== "undefined" ? new IdbSyncStore(userId) : new MemorySyncStore();
    this.engine = new SyncEngine({
      adapter: new HttpSyncAdapter(),
      store: this.store,
      isOnline: () => typeof navigator === "undefined" || navigator.onLine,
    });
    this.listenForLocalWrites();
    try {
      const stored = await fetchStoredKeyring();
      this.wraps = Array.isArray(stored.wraps) ? stored.wraps : [];
      this.keyVersion = this.wraps.reduce((max, wrap) => Math.max(max, wrap.keyVersion), 1);
      this.setStatus(this.wraps.length > 0 ? "locked" : "setup_required");
    } catch {
      this.setStatus("unavailable");
    }
  }

  /** Create the first keyring and return the one-time recovery key. */
  async setup(passphrase?: string): Promise<string> {
    if (!this.userId) throw new Error("Sign in before setting up encrypted sync.");
    const keyring = await createUserKeyring(passphrase);
    await publishKeyring({
      deviceId: deviceId(),
      label: typeof navigator !== "undefined" ? navigator.platform.slice(0, 80) : "This device",
      keyVersion: keyring.keyVersion,
      wraps: keyring.wraps,
    });
    this.dataKey = keyring.dataKey;
    this.keyVersion = keyring.keyVersion;
    this.wraps = keyring.wraps;
    this.setStatus("ready");
    return keyring.recoveryKey;
  }

  async unlockWithRecoveryKey(recoveryKey: string): Promise<void> {
    const wrap = this.wraps.find((entry) => entry.method === "recovery");
    if (!wrap) throw new Error("No recovery wrap is available for this account.");
    this.dataKey = await unlockWithRecoveryKey(wrap, recoveryKey);
    this.keyVersion = wrap.keyVersion;
    this.setStatus("ready");
  }

  async unlockWithPassphrase(passphrase: string): Promise<void> {
    const wrap = this.wraps.find((entry) => entry.method === "passphrase");
    if (!wrap) throw new Error("This account has no encryption passphrase.");
    this.dataKey = await unlockWithPassphrase(wrap, passphrase);
    this.keyVersion = wrap.keyVersion;
    this.setStatus("ready");
  }

  async addPassphrase(passphrase: string, recoveryKey: string): Promise<void> {
    if (!this.dataKey) throw new Error("Unlock encrypted sync before adding a passphrase.");
    const wrap = await addPassphraseWrap(
      { wraps: this.wraps, keyVersion: this.keyVersion },
      recoveryKey,
      passphrase,
    );
    const wraps = [...this.wraps.filter((entry) => entry.method !== "passphrase"), wrap];
    await publishKeyring({
      deviceId: deviceId(),
      label: "This device",
      keyVersion: this.keyVersion,
      wraps,
    });
    this.wraps = wraps;
  }

  /** Drop the DEK from memory; encrypted cache and queue stay on disk. */
  lock(): void {
    this.dataKey = null;
    this.knownIds.clear();
    if (this.lifecycle === "ready" || this.lifecycle === "syncing") this.setStatus("locked");
  }

  async clearForDeletion(): Promise<void> {
    const userId = this.userId;
    this.lock();
    try {
      if (userId) await clearEncryptedSyncCache(userId);
    } finally {
      this.userId = null;
      this.setStatus("unavailable");
    }
  }

  /** Called by the storage service after an encrypted local write. */
  async captureLocalWrite(key: string, data: any[]): Promise<void> {
    if (!this.dataKey || !this.userId || !this.engine) return;
    if (!Array.isArray(data)) return;
    const ids = new Set<string>();
    for (const item of data) {
      if (!item || typeof item !== "object") continue;
      const rawId = typeof item.id === "string" && item.id ? item.id : null;
      if (!rawId) continue;
      const recordId = safeRecordId(rawId);
      ids.add(recordId);
      try {
        const ciphertext = await encryptRecord(
          this.dataKey,
          item,
          recordAad({ userId: this.userId, collection: key, recordId, keyVersion: this.keyVersion }),
        );
        await this.engine.enqueueUpsert({
          collection: key,
          recordId,
          ciphertext,
          encryptionVersion: 1,
          keyVersion: this.keyVersion,
          updatedAt: new Date().toISOString(),
        });
      } catch {
        this.setStatus("error");
      }
    }

    const previous = this.knownIds.get(key) ?? new Set<string>();
    for (const removed of previous) {
      if (ids.has(removed)) continue;
      try {
        await this.engine.enqueueDelete(key, removed);
      } catch {
        // The record may never have been queued; nothing to delete remotely.
      }
    }
    this.knownIds.set(key, ids);
    void this.syncNow().catch(() => undefined);
  }

  async syncNow(): Promise<SyncStatus> {
    if (!this.engine || !this.dataKey) throw new Error("Unlock encrypted sync first.");
    if (this.syncPromise) return this.syncPromise;
    this.setStatus("syncing");
    this.syncPromise = (async () => {
      try {
        const status = await this.engine!.sync();
        await this.applyRemoteToLocal();
        this.setStatus(
          status === "conflict"
            ? "conflict"
            : status === "pending"
              ? "pending"
              : status === "error"
                ? "error"
                : "ready",
        );
        return status;
      } catch (error) {
        this.setStatus(
          error instanceof Error && /offline/i.test(error.message) ? "offline" : "error",
        );
        throw error;
      } finally {
        this.syncPromise = null;
      }
    })();
    return this.syncPromise;
  }

  getState(): Promise<SyncState> {
    if (!this.engine) return Promise.resolve({ records: [], conflicts: [], cursor: null, lastSyncAt: null });
    return this.engine.getState();
  }

  /** Decrypt remote records and merge them into the encrypted local collections. */
  private async applyRemoteToLocal(): Promise<void> {
    if (!this.engine || !this.dataKey || !this.userId) return;
    const state = await this.engine.getState();
    const { storage } = await import("../lib/storage");
    const grouped = new Map<string, any[]>();
    const replaceCollections = new Set<string>();
    const deleted = new Map<string, Set<string>>();

    for (const record of state.records) {
      if (record.dirty) continue; // an unsent local edit is authoritative here
      try {
        const value = await decryptRecord<any>(
          this.dataKey,
          record.ciphertext,
          recordAad({
            userId: this.userId,
            collection: record.collection,
            recordId: record.recordId,
            keyVersion: record.keyVersion,
          }),
        );
        if (record.deletedAt) {
          if (!deleted.has(record.collection)) deleted.set(record.collection, new Set());
          deleted.get(record.collection)!.add(
            typeof value?.id === "string" ? safeRecordId(value.id) : record.recordId,
          );
          continue;
        }
        if (Array.isArray(value)) {
          grouped.set(record.collection, value);
          replaceCollections.add(record.collection);
        } else if (value && typeof value === "object") {
          if (!grouped.has(record.collection)) grouped.set(record.collection, []);
          grouped.get(record.collection)!.push(value);
        }
      } catch {
        // Wrong key version or tampered ciphertext is left in the encrypted
        // cache and never partially rendered.
      }
    }

    for (const [key, items] of grouped) {
      if (replaceCollections.has(key)) {
        storage.replaceFromSync(key, items);
      } else {
        storage.mergeFromSync(key, items, deleted.get(key));
      }
      this.knownIds.set(
        key,
        new Set(items.filter((item) => item?.id).map((item) => safeRecordId(String(item.id)))),
      );
    }
    for (const [key, ids] of deleted) {
      if (grouped.has(key)) continue;
      storage.mergeFromSync(key, [], ids);
    }
  }

  /**
   * Encrypt the existing local cache into the sync queue, upload it, then
   * verify every record. The original localStorage collection is untouched
   * until the sync has succeeded.
   */
  async migrateLocalData(collections: Record<string, unknown>): Promise<MigrationReport> {
    if (!this.dataKey || !this.userId || !this.engine) {
      throw new Error("Unlock encrypted sync before migrating local data.");
    }
    const plan = planLegacyMigration(collections);
    const report: MigrationReport = {
      discovered: plan.items.length + plan.skipped.length + plan.malformed.length,
      encrypted: 0,
      uploaded: 0,
      verified: 0,
      skipped: plan.skipped.length,
      malformed: [...plan.malformed],
      errors: [],
      completed: false,
    };

    for (const item of plan.items) {
      try {
        const ciphertext = await encryptRecord(
          this.dataKey,
          item.value,
          recordAad({
            userId: this.userId,
            collection: item.collection,
            recordId: item.recordId,
            keyVersion: this.keyVersion,
          }),
        );
        report.encrypted += 1;
        await this.engine.enqueueUpsert({
          collection: item.collection,
          recordId: item.recordId,
          ciphertext,
          encryptionVersion: 1,
          keyVersion: this.keyVersion,
          updatedAt: new Date().toISOString(),
        });
      } catch (error) {
        report.errors.push({
          collection: item.collection,
          recordId: item.recordId,
          error: error instanceof Error ? error.message : "encryption failed",
        });
      }
    }

    try {
      await this.syncNow();
    } catch (error) {
      report.errors.push({
        collection: "*",
        recordId: "*",
        error: error instanceof Error ? error.message : "sync failed",
      });
    }

    const state = await this.engine.getState();
    for (const item of plan.items) {
      const record = state.records.find(
        (entry) => entry.collection === item.collection && entry.recordId === item.recordId,
      );
      if (!record) continue;
      report.uploaded += 1;
      if (!record.dirty) report.verified += 1;
    }
    report.completed =
      report.errors.length === 0 && report.verified === plan.items.length && report.encrypted === plan.items.length;
    return report;
  }

  /** Client-side decrypted export. Requires an unlocked DEK. */
  async exportDecrypted(): Promise<Array<{ collection: string; recordId: string; value: unknown }>> {
    if (!this.engine || !this.dataKey || !this.userId) throw new Error("Unlock encrypted sync first.");
    const state = await this.engine.getState();
    const output: Array<{ collection: string; recordId: string; value: unknown }> = [];
    for (const record of state.records) {
      if (record.deletedAt) continue;
      try {
        output.push({
          collection: record.collection,
          recordId: record.recordId,
          value: await decryptRecord(
            this.dataKey,
            record.ciphertext,
            recordAad({
              userId: this.userId,
              collection: record.collection,
              recordId: record.recordId,
              keyVersion: record.keyVersion,
            }),
          ),
        });
      } catch {
        // Never export unreadable or tampered records as plaintext.
      }
    }
    return output;
  }
}

export const personalSync = new PersonalSyncService();
