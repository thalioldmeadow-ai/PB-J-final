/**
 * Encrypted local cache and pending-operation queue.
 *
 * Only ciphertext envelopes, revisions and sync cursors live here. The DEK is
 * never written to IndexedDB or localStorage; locking the app drops it from
 * memory while leaving this cache intact for the next unlock.
 */

import { emptySyncState, type LocalStateStore, type SyncState } from "./engine";

const DB_NAME = "pbj-encrypted-sync";
const DB_VERSION = 1;
const STORE = "state";
// Cache state is scoped per account so switching users can never upload or
// merge another account's records.
const stateKey = (userId: string): string => `sync-state:${userId}`;

const openDb = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is not available in this browser"));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open the encrypted cache"));
  });

export class IdbSyncStore implements LocalStateStore {
  constructor(private readonly userId: string) {}

  async load(): Promise<SyncState> {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const request = db.transaction(STORE, "readonly").objectStore(STORE).get(stateKey(this.userId));
        request.onsuccess = () => resolve((request.result as SyncState | undefined) ?? emptySyncState());
        request.onerror = () => reject(request.error ?? new Error("Could not read the encrypted cache"));
      });
    } finally {
      db.close();
    }
  }

  async save(state: SyncState): Promise<void> {
    const db = await openDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE, "readwrite");
        tx.objectStore(STORE).put(state, stateKey(this.userId));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("Could not save the encrypted cache"));
      });
    } finally {
      db.close();
    }
  }
}

/** Remove one account's encrypted cache after deletion or explicit reset. */
export const clearEncryptedSyncCache = async (userId: string): Promise<void> => {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).delete(stateKey(userId));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Could not clear the encrypted cache"));
    });
  } finally {
    db.close();
  }
};
