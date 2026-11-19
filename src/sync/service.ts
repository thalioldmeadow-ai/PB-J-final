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
  createRotatedKeyring,
  createUserKeyring,
  unlockWithPassphrase as unwrapPassphrase,
  unlockWithRecoveryKey as unwrapRecoveryKey,
  type KeyWrap,
} from "./keyring";
import {
  MemorySyncStore,
  SyncEngine,
  type SyncState,
  type SyncStatus,
} from "./engine";
import { IdbSyncStore, clearEncryptedSyncCache } from "./idb";
import {
  HttpSyncAdapter,
  SyncRequestError,
  fetchStoredKeyring,
  publishKeyring,
  revokeDevice as revokeDeviceRequest,
  type StoredDevice,
} from "./http";
import { planLegacyMigration, type MigrationReport } from "./migration";
import { reencryptRecords, type RotationReport } from "./rotation";

export type SyncLifecycle =
  | "unavailable"
  | "setup_required"
  | "locked"
  | "ready"
  | "syncing"
  | "offline"
  | "pending"
  | "conflict"
  | "revoked"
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
  private dataKeys = new Map<number, CryptoKey>();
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
    this.dataKeys.clear();
    this.knownIds.clear();
    this.store = typeof indexedDB !== "undefined" ? new IdbSyncStore(userId) : new MemorySyncStore();
    this.engine = new SyncEngine({
      adapter: new HttpSyncAdapter(deviceId),
      store: this.store,
      isOnline: () => typeof navigator === "undefined" || navigator.onLine,
    });
    this.listenForLocalWrites();
    try {
      const stored = await fetchStoredKeyring(deviceId);
      this.wraps = Array.isArray(stored.wraps) ? stored.wraps : [];
      this.keyVersion = this.wraps.reduce((max, wrap) => Math.max(max, wrap.keyVersion), 1);
      this.setStatus(this.wraps.length > 0 ? "locked" : "setup_required");
      // Seed the known ids so deleting an existing item before the first sync
      // still queues a tombstone. This is metadata only; no item is decrypted.
      try {
        const { storage } = await import("../lib/storage");
        for (const [key, value] of Object.entries(storage.allCollections())) {
          if (!Array.isArray(value)) continue;
          this.knownIds.set(
            key,
            new Set(
              value
                .filter((item) => item && typeof item === "object" && typeof item.id === "string")
                .map((item) => safeRecordId((item as { id: string }).id)),
            ),
          );
        }
      } catch {
        // The storage bridge will seed ids on its first write.
      }
        } catch (error) {
      // A revoked device is a different state from an unavailable server: the
      // user needs to know why this device stopped syncing.
      this.setStatus(
        error instanceof SyncRequestError && error.code === "device_revoked" ? "revoked" : "unavailable",
      );
    }
  }

  /** The stable id this browser uses as its sync enrolment. */
  getDeviceId(): string {
    return deviceId();
  }

  /** Devices enrolled on this account, including revoked ones. */
  async listDevices(): Promise<StoredDevice[]> {
    const stored = await fetchStoredKeyring(deviceId);
    return Array.isArray(stored.devices) ? stored.devices : [];
  }

  /**
   * Revoke one enrolled device. From then on the server refuses that device id
   * for pull, push and re-enrolment. This never deletes records, key wraps or
   * other devices, and it cannot erase data or keys the revoked device already
   * downloaded before the revocation.
   */
  async revokeDevice(target: string): Promise<{ ok: boolean; alreadyRevoked?: boolean }> {
    const result = await revokeDeviceRequest(target);
    if (target === deviceId()) {
      this.lock();
      this.setStatus("revoked");
    }
    return result;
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
    this.dataKeys.set(keyring.keyVersion, keyring.dataKey);
    this.dataKey = keyring.dataKey;
    this.keyVersion = keyring.keyVersion;
    this.wraps = keyring.wraps;
    this.setStatus("ready");
    return keyring.recoveryKey;
  }

  private installKeys(keys: Map<number, CryptoKey>): void {
    if (keys.size === 0) throw new Error("No matching key wrap could be unlocked.");
    const newestVersion = Math.max(...this.wraps.map((wrap) => wrap.keyVersion), ...keys.keys());
    const unlockedVersion = Math.max(...keys.keys());
    // A passphrase wrap from before a rotation can open old records but not the
    // newest key version. Never report "ready" in that state: it would silently
    // hide new records and write new local edits under an obsolete key. The
    // check therefore runs before anything is installed, so a rejected unlock
    // leaves no data key in memory and cannot leave the service half-unlocked.
    if (unlockedVersion < newestVersion) {
      // A device that is already unlocked with the newest version keeps that
      // state: a failed attempt with an obsolete secret must not demote it.
      if (this.dataKey === null || this.keyVersion < newestVersion) this.setStatus("locked");
      throw new Error(
        `This secret only unlocks key version ${unlockedVersion}; key version ${newestVersion} needs its recovery wrap. Use the recovery key to unlock the newest data.`,
      );
    }
    this.dataKeys = keys;
    this.dataKey = keys.get(unlockedVersion) ?? null;
    this.keyVersion = unlockedVersion;
    this.setStatus("ready");
  }

  private mergeWraps(additional: KeyWrap[]): void {
    const merged = new Map(this.wraps.map((wrap) => [`${wrap.method}:${wrap.keyVersion}`, wrap]));
    for (const wrap of additional) merged.set(`${wrap.method}:${wrap.keyVersion}`, wrap);
    this.wraps = [...merged.values()];
  }

  private async enrolDevice(): Promise<void> {
    const wraps = this.wraps.filter((wrap) => wrap.keyVersion === this.keyVersion);
    if (!wraps.some((wrap) => wrap.method === "recovery")) return;
    await publishKeyring({
      deviceId: deviceId(),
      label: typeof navigator !== "undefined" ? navigator.platform.slice(0, 80) : "This device",
      keyVersion: this.keyVersion,
      wraps,
    });
  }

  /**
   * Try every recovery wrap, not just the first one. After rotation there are
   * multiple key versions; the same recovery key opens each version, and all
   * successful keys are kept in memory so mixed-version records can be read.
   */
  /** A revoked device must say so instead of reporting a missing secret. */
  private refuseIfRevoked(): void {
    if (this.lifecycle === "revoked") {
      throw new Error(
        "This device was revoked for encrypted sync. Sign in on an authorised device, or enrol this browser again.",
      );
    }
  }

  async unlockWithRecoveryKey(recoveryKey: string): Promise<void> {
    this.refuseIfRevoked();
    const wraps = this.wraps
      .filter((entry) => entry.method === "recovery")
      .sort((a, b) => b.keyVersion - a.keyVersion);
    if (wraps.length === 0) throw new Error("No recovery wrap is available for this account.");
    const keys = new Map<number, CryptoKey>();
    let lastError: unknown;
    for (const wrap of wraps) {
      try {
        keys.set(wrap.keyVersion, await unwrapRecoveryKey(wrap, recoveryKey));
      } catch (error) {
        lastError = error;
      }
    }
    if (keys.size === 0) {
      throw lastError instanceof Error ? lastError : new Error("That recovery key did not unlock this account.");
    }
    this.installKeys(keys);
    void this.enrolDevice().catch(() => undefined);
  }

  async unlockWithPassphrase(passphrase: string): Promise<void> {
    this.refuseIfRevoked();
    const wraps = this.wraps
      .filter((entry) => entry.method === "passphrase")
      .sort((a, b) => b.keyVersion - a.keyVersion);
    if (wraps.length === 0) throw new Error("This account has no encryption passphrase.");
    const keys = new Map<number, CryptoKey>();
    let lastError: unknown;
    for (const wrap of wraps) {
      try {
        keys.set(wrap.keyVersion, await unwrapPassphrase(wrap, passphrase));
      } catch (error) {
        lastError = error;
      }
    }
    if (keys.size === 0) {
      throw lastError instanceof Error ? lastError : new Error("That passphrase did not unlock this account.");
    }
    this.installKeys(keys);
    void this.enrolDevice().catch(() => undefined);
  }

  async addPassphrase(passphrase: string, recoveryKey: string): Promise<void> {
    const current = this.wraps.filter((entry) => entry.keyVersion === this.keyVersion);
    if (!this.dataKey || current.length === 0) {
      throw new Error("Unlock encrypted sync before adding a passphrase.");
    }
    const wrap = await addPassphraseWrap(
      { wraps: current, keyVersion: this.keyVersion },
      recoveryKey,
      passphrase,
    );
    const wraps = [...current.filter((entry) => entry.method !== "passphrase"), wrap];
    await publishKeyring({
      deviceId: deviceId(),
      label: "This device",
      keyVersion: this.keyVersion,
      wraps,
    });
    this.mergeWraps([wrap]);
  }

  /**
   * Generate a new DEK and move every known record to it. The new wrap is
   * published before any record is converted, so an interrupted rotation is
   * resumable and old records remain readable with their old key version.
   * Old wraps are intentionally retained; deleting them is a later step.
   */
  async rotateDataKey(recoveryKey: string): Promise<RotationReport> {
    if (!this.engine || !this.dataKey || !this.userId) {
      throw new Error("Unlock encrypted sync before rotating the key.");
    }
    const versions = new Set(this.wraps.map((wrap) => wrap.keyVersion));
    if ([...versions].some((version) => !this.dataKeys.has(version))) {
      throw new Error("Unlock the newest key version before rotating this account.");
    }
    const currentRecovery = this.wraps.find(
      (wrap) => wrap.method === "recovery" && wrap.keyVersion === this.keyVersion,
    );
    if (!currentRecovery) throw new Error("The current key version has no recovery wrap.");

    // Pull first so records created on another device are included.
    await this.syncNow();
    await unwrapRecoveryKey(currentRecovery, recoveryKey);

    // If a previous rotation was interrupted, finish that conversion instead
    // of creating yet another key version.
    const before = await this.engine.getState();
    if (before.records.some((record) => record.keyVersion !== this.keyVersion)) {
      return this.convertToVersion(this.keyVersion);
    }

    const targetVersion = Math.max(this.keyVersion, ...this.wraps.map((wrap) => wrap.keyVersion)) + 1;
    const rotated = await createRotatedKeyring(recoveryKey, targetVersion);
    await publishKeyring({
      deviceId: deviceId(),
      label: typeof navigator !== "undefined" ? navigator.platform.slice(0, 80) : "This device",
      keyVersion: targetVersion,
      wraps: rotated.wraps,
    });
    this.mergeWraps(rotated.wraps);
    this.dataKeys.set(targetVersion, rotated.dataKey);
    this.dataKey = rotated.dataKey;
    this.keyVersion = targetVersion;
    return this.convertToVersion(targetVersion);
  }

  /** Continue a rotation that was interrupted, without creating another key. */
  async resumeRotation(): Promise<RotationReport> {
    if (!this.engine || !this.userId) throw new Error("Unlock encrypted sync before rotating the key.");
    const targetVersion = Math.max(this.keyVersion, ...this.wraps.map((wrap) => wrap.keyVersion));
    const key = this.dataKeys.get(targetVersion);
    if (!key) throw new Error("The newest key version is not unlocked on this device.");
    this.dataKey = key;
    this.keyVersion = targetVersion;
    return this.convertToVersion(targetVersion);
  }

  private async convertToVersion(targetVersion: number): Promise<RotationReport> {
    const state = await this.engine!.getState();
    const targetKey = this.dataKeys.get(targetVersion);
    if (!targetKey) throw new Error("The target key version is not unlocked.");
    const report = await reencryptRecords({
      records: state.records,
      targetKeyVersion: targetVersion,
      decrypt: async (record) => {
        const key = this.dataKeys.get(record.keyVersion);
        if (!key) throw new Error(`key version ${record.keyVersion} is not unlocked`);
        return decryptRecord(
          key,
          record.ciphertext,
          recordAad({
            userId: this.userId!,
            collection: record.collection,
            recordId: record.recordId,
            keyVersion: record.keyVersion,
          }),
        );
      },
      encrypt: async (record, value) =>
        encryptRecord(
          targetKey,
          value,
          recordAad({
            userId: this.userId!,
            collection: record.collection,
            recordId: record.recordId,
            keyVersion: targetVersion,
          }),
        ),
      queue: async (record, ciphertext) => {
        await this.engine!.enqueueUpsert({
          collection: record.collection,
          recordId: record.recordId,
          ciphertext,
          encryptionVersion: 1,
          keyVersion: targetVersion,
          deletedAt: record.deletedAt,
        });
      },
    });

    try {
      await this.syncNow();
    } catch (error) {
      report.failures.push({
        collection: "*",
        recordId: "*",
        error: error instanceof Error ? error.message : "sync failed",
      });
    }
    const after = await this.engine!.getState();
    report.remaining = after.records.filter(
      (record) => record.keyVersion !== targetVersion || record.dirty,
    ).length;
    report.completed = report.failures.length === 0 && report.remaining === 0;
    return report;
  }

  /** Drop the DEK from memory; encrypted cache and queue stay on disk. */
  lock(): void {
    this.dataKey = null;
    this.dataKeys.clear();
    this.knownIds.clear();
    if (this.lifecycle === "ready" || this.lifecycle === "syncing") this.setStatus("locked");
  }

  /**
   * Erase this account's encrypted cache and in-memory material after the
   * server account is deleted. The cached ciphertext, its pending queue and the
   * wrapped key material are useless without the account, but they are still
   * the user's data and must not be left behind on a shared device.
   */
  async clearForDeletion(): Promise<void> {
    const userId = this.userId;
    this.lock();
    try {
      if (userId) await clearEncryptedSyncCache(userId);
    } finally {
      this.userId = null;
      this.engine = null;
      this.store = new MemorySyncStore();
      this.wraps = [];
      this.keyVersion = 1;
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
    const engine = this.engine;
    if (!engine || !this.dataKey) throw new Error("Unlock encrypted sync first.");
    if (this.syncPromise) return this.syncPromise;
    this.setStatus("syncing");
    this.syncPromise = (async () => {
      try {
        const status = await engine.sync();
        await this.applyRemoteToLocal();
        // The account may have been deleted while this request was in flight.
        if (!this.userId) return status;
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

  async getConflicts(): Promise<Array<{ id: string; collection: string; recordId: string }>> {
    if (!this.engine) return [];
    const state = await this.engine.getState();
    return state.conflicts.map(({ id, collection, recordId }) => ({ id, collection, recordId }));
  }

  async resolveConflict(id: string, choice: "local" | "remote"): Promise<void> {
    if (!this.engine) throw new Error("Encrypted sync is not active.");
    await this.engine.resolveConflict(id, choice);
    await this.syncNow();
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
        const key = this.dataKeys.get(record.keyVersion);
        if (!key) continue;
        const value = await decryptRecord<any>(
          key,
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
          // Local collections use the raw item id (`entry/1`), while the sync
          // record id may be sanitised (`entry_1`). Tombstones must target the
          // raw local id or the item is never removed.
          deleted.get(record.collection)!.add(
            typeof value?.id === "string" ? value.id : record.recordId,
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
        const key = this.dataKeys.get(record.keyVersion);
        if (!key) continue;
        output.push({
          collection: record.collection,
          recordId: record.recordId,
          value: await decryptRecord(
            key,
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
