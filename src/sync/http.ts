/**
 * Same-origin HTTP adapter for encrypted sync. The HttpOnly session cookie is
 * sent automatically; no Supabase token or encryption key is exposed here.
 */

import type { PushOperation, PushResult, RemoteAdapter, SyncRecord } from "./engine";
import type { KeyWrap } from "./keyring";

const request = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
  const response = await fetch(`/api/sync${path}`, {
    ...init,
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(init.headers || {}) },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      body && typeof body.error === "string" ? body.error : "Encrypted sync is unavailable right now.";
    throw new Error(message);
  }
  return body as T;
};

export class HttpSyncAdapter implements RemoteAdapter {
  async pull(): Promise<SyncRecord[]> {
    const body = await request<{ records: SyncRecord[]; truncated?: boolean }>("/pull");
    if (body.truncated) {
      throw new Error(
        "There are more encrypted records than one sync page can hold. No records were dropped; ask the owner to add pagination before syncing this account.",
      );
    }
    return Array.isArray(body.records) ? body.records : [];
  }

  async push(operations: PushOperation[]): Promise<PushResult[]> {
    const body = await request<{ results: PushResult[] }>("/push", {
      method: "POST",
      body: JSON.stringify({
        operations: operations.map((operation) => ({
          ...operation,
          ciphertext: { ...operation.ciphertext, keyVersion: operation.keyVersion },
        })),
      }),
    });
    return Array.isArray(body.results) ? body.results : [];
  }
}

export interface StoredKeyring {
  wraps: KeyWrap[];
  devices: Array<{ deviceId: string; label: string; keyVersion: number; lastSeenAt: string }>;
}

export const fetchStoredKeyring = (): Promise<StoredKeyring> =>
  request<StoredKeyring>("/keyring");

export const publishKeyring = (input: {
  deviceId: string;
  label: string;
  keyVersion: number;
  wraps: KeyWrap[];
}): Promise<{ ok: boolean }> =>
  request<{ ok: boolean }>("/keyring", {
    method: "POST",
    body: JSON.stringify(input),
  });
