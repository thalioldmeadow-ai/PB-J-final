/**
 * Same-origin HTTP adapter for encrypted sync. The HttpOnly session cookie is
 * sent automatically; no Supabase token or encryption key is exposed here.
 */

import type { PushOperation, PushResult, RemoteAdapter, SyncRecord } from "./engine";
import type { KeyWrap } from "./keyring";

/** A sync transport failure, with the server's machine-readable code. */
export class SyncRequestError extends Error {
  constructor(
    message: string,
    readonly code: string | null = null,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = "SyncRequestError";
  }
}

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
    const code = body && typeof body.code === "string" ? body.code : null;
    throw new SyncRequestError(message, code, response.status);
  }
  return body as T;
};

export class HttpSyncAdapter implements RemoteAdapter {
  /**
   * The device id identifies this enrolment to the server, which refuses a
   * revoked device. It is not a secret and carries no authority on its own:
   * the session cookie still decides which account is being synced.
   */
  constructor(private readonly deviceId: () => string = () => "") {}

  private headers(): Record<string, string> {
    const device = this.deviceId();
    return device ? { "x-pbj-device-id": device } : {};
  }

  async pull(): Promise<SyncRecord[]> {
    const body = await request<{ records: SyncRecord[]; truncated?: boolean }>("/pull", {
      headers: this.headers(),
    });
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
      headers: this.headers(),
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

export interface StoredDevice {
  deviceId: string;
  label: string;
  keyVersion: number;
  lastSeenAt: string;
  revokedAt: string | null;
}

export interface StoredKeyring {
  wraps: KeyWrap[];
  devices: StoredDevice[];
}

export const fetchStoredKeyring = (deviceId: () => string): Promise<StoredKeyring> =>
  request<StoredKeyring>("/keyring", {
    headers: deviceId() ? { "x-pbj-device-id": deviceId() } : {},
  });

export const revokeDevice = async (deviceId: string): Promise<{ ok: boolean; alreadyRevoked?: boolean }> =>
  request<{ ok: boolean; alreadyRevoked?: boolean }>(
    `/devices/${encodeURIComponent(deviceId)}/revoke`,
    { method: "POST", body: JSON.stringify({}) },
  );

export const publishKeyring = (input: {
  deviceId: string;
  label: string;
  keyVersion: number;
  wraps: KeyWrap[];
}): Promise<{ ok: boolean }> =>
  request<{ ok: boolean }>("/keyring", {
    method: "POST",
    headers: { "x-pbj-device-id": input.deviceId },
    body: JSON.stringify(input),
  });
