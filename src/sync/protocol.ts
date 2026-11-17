/**
 * Shared wire contract for encrypted sync. No plaintext personal content is
 * accepted here: records are opaque AES-GCM envelopes plus routing metadata.
 */

import type { EncryptedPayload } from "./crypto";
import type { PushOperation, SyncRecord } from "./engine";

export const MAX_PUSH_OPERATIONS = 50;
export const MAX_PULL_RECORDS = 1000;
export const MAX_CIPHERTEXT_CHARS = 96 * 1024;
export const MAX_BATCH_CHARS = 2 * 1024 * 1024;
export const COLLECTION_PATTERN = /^[a-z0-9][a-z0-9_.:-]{0,79}$/;
export const RECORD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,199}$/;

export interface WireRecord extends EncryptedPayload {
  keyVersion: number;
}

export interface ValidationFailure {
  ok: false;
  error: string;
  code: "invalid_payload" | "too_large" | "untrusted_field";
}

export type ValidatedPush =
  | { ok: true; operations: PushOperation[] }
  | ValidationFailure;

const isIsoDate = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value));

const isEnvelope = (value: unknown): value is WireRecord => {
  if (!value || typeof value !== "object") return false;
  const envelope = value as Partial<WireRecord>;
  return (
    envelope.v === 1 &&
    envelope.alg === "A256GCM" &&
    typeof envelope.iv === "string" &&
    /^[A-Za-z0-9_-]{16}$/.test(envelope.iv) &&
    typeof envelope.ct === "string" &&
    /^[A-Za-z0-9_-]{16,}$/.test(envelope.ct) &&
    typeof envelope.keyVersion === "number" &&
    Number.isInteger(envelope.keyVersion) &&
    envelope.keyVersion >= 0 &&
    envelope.keyVersion <= 1000
  );
};

/** Reject attempts to supply an owner id from the browser. */
export const hasUntrustedOwnerField = (value: unknown): boolean => {
  if (!value || typeof value !== "object") return false;
  return ["user_id", "userId", "ownerId", "owner_id"].some((field) => field in (value as object));
};

export const validatePushPayload = (body: unknown): ValidatedPush => {
  if (!body || typeof body !== "object") {
    return { ok: false, error: "A JSON object is required.", code: "invalid_payload" };
  }
  const raw = body as { operations?: unknown };
  if (!Array.isArray(raw.operations) || raw.operations.length === 0) {
    return { ok: false, error: "At least one operation is required.", code: "invalid_payload" };
  }
  if (raw.operations.length > MAX_PUSH_OPERATIONS) {
    return { ok: false, error: `At most ${MAX_PUSH_OPERATIONS} operations are allowed.`, code: "too_large" };
  }
  if (JSON.stringify(body).length > MAX_BATCH_CHARS) {
    return { ok: false, error: "The sync batch is too large.", code: "too_large" };
  }

  const operations: PushOperation[] = [];
  for (const candidate of raw.operations) {
    if (hasUntrustedOwnerField(candidate)) {
      return {
        ok: false,
        error: "Ownership is derived from the signed-in session, not the request.",
        code: "untrusted_field",
      };
    }
    if (!candidate || typeof candidate !== "object") {
      return { ok: false, error: "Every operation must be an object.", code: "invalid_payload" };
    }
    const op = candidate as Partial<PushOperation> & { ciphertext?: unknown };
    if (typeof op.operationId !== "string" || !/^[a-f0-9]{16,80}$/i.test(op.operationId)) {
      return { ok: false, error: "Invalid operation id.", code: "invalid_payload" };
    }
    if (typeof op.collection !== "string" || !COLLECTION_PATTERN.test(op.collection)) {
      return { ok: false, error: "Invalid collection name.", code: "invalid_payload" };
    }
    if (typeof op.recordId !== "string" || !RECORD_ID_PATTERN.test(op.recordId)) {
      return { ok: false, error: "Invalid record id.", code: "invalid_payload" };
    }
    if (!isEnvelope(op.ciphertext)) {
      return { ok: false, error: "Invalid encrypted payload.", code: "invalid_payload" };
    }
    if (op.ciphertext.ct.length > MAX_CIPHERTEXT_CHARS) {
      return { ok: false, error: "An encrypted record is too large.", code: "too_large" };
    }
    if (!Number.isInteger(op.encryptionVersion) || (op.encryptionVersion as number) < 1) {
      return { ok: false, error: "Invalid encryption version.", code: "invalid_payload" };
    }
    if (!Number.isInteger(op.baseRevision) || (op.baseRevision as number) < 0) {
      return { ok: false, error: "Invalid base revision.", code: "invalid_payload" };
    }
    if (!isIsoDate(op.updatedAt)) {
      return { ok: false, error: "Invalid client update time.", code: "invalid_payload" };
    }
    if (op.deletedAt !== null && !isIsoDate(op.deletedAt)) {
      return { ok: false, error: "Invalid deletion time.", code: "invalid_payload" };
    }
    operations.push({
      operationId: op.operationId,
      collection: op.collection,
      recordId: op.recordId,
      ciphertext: {
        v: 1,
        alg: "A256GCM",
        iv: op.ciphertext.iv,
        ct: op.ciphertext.ct,
      },
      encryptionVersion: op.encryptionVersion,
      keyVersion: op.ciphertext.keyVersion,
      baseRevision: op.baseRevision,
      updatedAt: op.updatedAt,
      deletedAt: op.deletedAt ?? null,
    });
  }
  return { ok: true, operations };
};

export interface WireRow {
  collection: string;
  record_id: string;
  // `vault_records.ciphertext` is a text column, so PostgREST returns the JSON
  // envelope as a string. Tests and newer callers may pass the parsed object.
  ciphertext: WireRecord | EncryptedPayload | string;
  revision: number;
  client_updated_at?: string | null;
  deleted_at?: string | null;
}

/** Map a database row to the engine's record shape without trusting user ids. */
export const rowToSyncRecord = (row: WireRow): SyncRecord | null => {
  let raw: unknown = row.ciphertext;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== "object") return null;
  const ciphertext = raw as Partial<WireRecord>;
  if (ciphertext.v !== 1 || ciphertext.alg !== "A256GCM") return null;
  if (typeof ciphertext.iv !== "string" || typeof ciphertext.ct !== "string") return null;
  const keyVersion =
    typeof ciphertext.keyVersion === "number" && Number.isInteger(ciphertext.keyVersion)
      ? ciphertext.keyVersion
      : 1;
  return {
    collection: row.collection,
    recordId: row.record_id,
    ciphertext: { v: 1, alg: "A256GCM", iv: ciphertext.iv, ct: ciphertext.ct },
    encryptionVersion: 1,
    keyVersion,
    revision: row.revision,
    updatedAt: row.client_updated_at || new Date(0).toISOString(),
    deletedAt: row.deleted_at ?? null,
  };
};

export const recordToWire = (record: SyncRecord): WireRecord => ({
  ...record.ciphertext,
  keyVersion: record.keyVersion,
});
