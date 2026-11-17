/**
 * Authenticated encrypted sync transport.
 *
 * The browser sends only ciphertext. The owner is always the signed-in session
 * user; `user_id` in a request body is rejected. Requests use the user's own
 * Supabase access token (never the service-role key), so the existing RLS
 * policies remain the final ownership boundary.
 */

import express, { Request, Response } from "express";
import { authUser, requireAuth } from "./auth";
import { supabaseAuthConfigured, supabaseSessionAccessToken } from "./supabaseAuth";
import {
  MAX_PULL_RECORDS,
  recordToWire,
  rowToSyncRecord,
  validatePushPayload,
  type WireRow,
} from "../src/sync/protocol";
import type { PushResult, SyncRecord } from "../src/sync/engine";

const router = express.Router();
router.use(requireAuth);

const env = (name: string): string => (process.env[name] || "").trim();
const baseUrl = (): string => env("SUPABASE_URL").replace(/\/+$/, "");

const rest = async (
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: any }> => {
  const response = await fetch(`${baseUrl()}${path}`, {
    ...init,
    headers: {
      apikey: env("SUPABASE_ANON_KEY"),
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let body: any = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { status: response.status, body };
};

const unavailable = (res: Response) =>
  res.status(503).json({
    error: "Encrypted sync is unavailable until this account uses Supabase sign-in.",
    code: "sync_unavailable",
  });

const sessionFor = (req: Request, res: Response): { userId: string; token: string } | null => {
  const user = authUser(req);
  const token = supabaseSessionAccessToken(req);
  if (!supabaseAuthConfigured() || !user || !token) {
    unavailable(res);
    return null;
  }
  return { userId: user.id, token };
};

const rowPath = (userId: string, collection: string, recordId: string): string =>
  `/rest/v1/vault_records?user_id=eq.${encodeURIComponent(userId)}` +
  `&collection=eq.${encodeURIComponent(collection)}&record_id=eq.${encodeURIComponent(recordId)}`;

const fetchRow = async (
  userId: string,
  token: string,
  collection: string,
  recordId: string,
): Promise<SyncRecord | null> => {
  const response = await rest(
    token,
    `${rowPath(userId, collection, recordId)}&select=collection,record_id,ciphertext,revision,client_updated_at,deleted_at&limit=1`,
  );
  if (response.status !== 200 || !Array.isArray(response.body) || !response.body[0]) return null;
  return rowToSyncRecord(response.body[0] as WireRow);
};

router.get("/pull", async (req: Request, res: Response) => {
  const session = sessionFor(req, res);
  if (!session) return;
  res.setHeader("Cache-Control", "no-store");
  try {
    const response = await rest(
      session.token,
      `/rest/v1/vault_records?user_id=eq.${encodeURIComponent(session.userId)}` +
        `&select=collection,record_id,ciphertext,revision,client_updated_at,deleted_at&order=revision.asc&limit=${MAX_PULL_RECORDS}`,
    );
    if (response.status !== 200 || !Array.isArray(response.body)) {
      return res.status(503).json({ error: "Encrypted records are temporarily unavailable.", code: "sync_unavailable" });
    }
    const rows = response.body as WireRow[];
    const records = rows
      .map(rowToSyncRecord)
      .filter((record): record is SyncRecord => record !== null);
    // Never silently truncate. The client refuses to merge a partial page.
    return res.json({ records, truncated: rows.length >= MAX_PULL_RECORDS });
  } catch {
    return res.status(503).json({ error: "Encrypted records are temporarily unavailable.", code: "sync_unavailable" });
  }
});

router.post("/push", async (req: Request, res: Response) => {
  const session = sessionFor(req, res);
  if (!session) return;
  res.setHeader("Cache-Control", "no-store");
  const validation = validatePushPayload(req.body);
  if (validation.ok === false) {
    return res.status(validation.code === "too_large" ? 413 : 400).json({
      error: validation.error,
      code: validation.code,
    });
  }

  const results: PushResult[] = [];
  for (const operation of validation.operations) {
    try {
      // Idempotency: a retried transport request returns the original result
      // instead of applying the same operation twice.
      const prior = await rest(
        session.token,
        `/rest/v1/vault_sync_operations?user_id=eq.${encodeURIComponent(session.userId)}` +
          `&operation_id=eq.${encodeURIComponent(operation.operationId)}&select=revision,collection,record_id&limit=1`,
      );
      if (prior.status === 200 && Array.isArray(prior.body) && prior.body[0]) {
        const priorRow = prior.body[0] as {
          collection?: string;
          record_id?: string;
          revision?: number;
        };
        // An operation id is a capability to replay one exact write. Never
        // return a different record just because the id was reused.
        if (priorRow.collection !== operation.collection || priorRow.record_id !== operation.recordId) {
          results.push({
            status: "failed",
            operationId: operation.operationId,
            error: "Operation id was already used for a different record.",
            retryable: false,
          });
          continue;
        }
        const existing = await fetchRow(
          session.userId,
          session.token,
          operation.collection,
          operation.recordId,
        );
        if (existing) {
          results.push({ status: "accepted", operationId: operation.operationId, record: existing });
          continue;
        }
      }

      const current = await fetchRow(
        session.userId,
        session.token,
        operation.collection,
        operation.recordId,
      );

      if (!current && operation.baseRevision !== 0) {
        results.push({
          status: "failed",
          operationId: operation.operationId,
          error: "The record no longer exists at the expected revision.",
          retryable: false,
        });
        continue;
      }

      if (current && current.revision !== operation.baseRevision) {
        results.push({ status: "conflict", operationId: operation.operationId, remote: current });
        continue;
      }

      const nextRevision = operation.baseRevision + 1;
      const payload = {
        user_id: session.userId,
        collection: operation.collection,
        record_id: operation.recordId,
        // The existing column is text, so persist the versioned envelope as
        // JSON text rather than relying on implicit object coercion.
        ciphertext: JSON.stringify(
          recordToWire({
            collection: operation.collection,
            recordId: operation.recordId,
            ciphertext: operation.ciphertext,
            encryptionVersion: operation.encryptionVersion,
            keyVersion: operation.keyVersion,
            revision: 0,
            updatedAt: operation.updatedAt,
            deletedAt: operation.deletedAt,
          }),
        ),
        revision: nextRevision,
        client_updated_at: operation.updatedAt,
        deleted_at: operation.deletedAt,
      };

      let write;
      if (!current) {
        write = await rest(session.token, "/rest/v1/vault_records", {
          method: "POST",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify(payload),
        });
      } else {
        write = await rest(session.token, `${rowPath(session.userId, operation.collection, operation.recordId)}&revision=eq.${operation.baseRevision}`, {
          method: "PATCH",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify({
            ciphertext: payload.ciphertext,
            revision: nextRevision,
            client_updated_at: payload.client_updated_at,
            deleted_at: payload.deleted_at,
          }),
        });
      }

      if (write.status < 200 || write.status >= 300) {
        const raced = await fetchRow(session.userId, session.token, operation.collection, operation.recordId);
        if (raced) {
          results.push({ status: "conflict", operationId: operation.operationId, remote: raced });
        } else {
          results.push({
            status: "failed",
            operationId: operation.operationId,
            error: "The record could not be saved.",
            retryable: true,
          });
        }
        continue;
      }

      await rest(session.token, "/rest/v1/vault_sync_operations", {
        method: "POST",
        headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
        body: JSON.stringify({
          user_id: session.userId,
          operation_id: operation.operationId,
          collection: operation.collection,
          record_id: operation.recordId,
          revision: nextRevision,
        }),
      });

      const saved = await fetchRow(session.userId, session.token, operation.collection, operation.recordId);
      if (!saved) {
        results.push({
          status: "failed",
          operationId: operation.operationId,
          error: "The saved record could not be read back.",
          retryable: true,
        });
      } else {
        results.push({ status: "accepted", operationId: operation.operationId, record: saved });
      }
    } catch {
      results.push({
        status: "failed",
        operationId: operation.operationId,
        error: "Temporary sync failure.",
        retryable: true,
      });
    }
  }

  return res.json({ results });
});

const isKeyWrap = (value: any): boolean =>
  Boolean(value) &&
  typeof value === "object" &&
  value.method !== undefined &&
  (value.method === "recovery" || value.method === "passphrase") &&
  Number.isInteger(value.keyVersion) &&
  value.keyVersion >= 0 &&
  value.keyVersion <= 1000 &&
  value.wrapped &&
  value.wrapped.v === 1 &&
  value.wrapped.alg === "A256GCM" &&
  typeof value.wrapped.iv === "string" &&
  /^[A-Za-z0-9_-]{16}$/.test(value.wrapped.iv) &&
  typeof value.wrapped.ct === "string" &&
  /^[A-Za-z0-9_-]{16,}$/.test(value.wrapped.ct);

const validateKeyring = (body: any): string | null => {
  if (!body || typeof body !== "object") return "A JSON object is required.";
  if (["user_id", "userId"].some((field) => field in body)) {
    return "Ownership is derived from the signed-in session, not the request.";
  }
  if (typeof body.deviceId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(body.deviceId)) {
    return "Invalid device id.";
  }
  if (typeof body.label !== "string" || body.label.length > 80) return "Invalid device label.";
  if (!Number.isInteger(body.keyVersion) || body.keyVersion < 1 || body.keyVersion > 1000) {
    return "Invalid key version.";
  }
  if (!Array.isArray(body.wraps) || body.wraps.length === 0 || body.wraps.length > 2) {
    return "One or two key wraps are required.";
  }
  if (!body.wraps.every(isKeyWrap)) return "Invalid key wrap.";
  if (!body.wraps.some((wrap: any) => wrap.method === "recovery")) {
    return "A recovery wrap is required.";
  }
  if (!body.wraps.every((wrap: any) => wrap.keyVersion === body.keyVersion)) {
    return "Key wrap versions must match.";
  }
  const passphrase = body.wraps.find((wrap: any) => wrap.method === "passphrase");
  if (
    passphrase &&
    (!passphrase.kdf ||
      passphrase.kdf.name !== "PBKDF2-SHA256" ||
      !Number.isInteger(passphrase.kdf.iterations) ||
      passphrase.kdf.iterations < 100_000 ||
      passphrase.kdf.iterations > 2_000_000 ||
      typeof passphrase.kdf.salt !== "string" ||
      !/^[A-Za-z0-9_-]{16,64}$/.test(passphrase.kdf.salt))
  ) {
    return "Invalid passphrase key-derivation settings.";
  }
  return null;
};

router.get("/keyring", async (req: Request, res: Response) => {
  const session = sessionFor(req, res);
  if (!session) return;
  res.setHeader("Cache-Control", "no-store");
  try {
    const [wraps, devices] = await Promise.all([
      rest(
        session.token,
        `/rest/v1/vault_key_wraps?user_id=eq.${encodeURIComponent(session.userId)}` +
          `&select=method,key_version,wrapped,kdf&order=key_version.desc`,
      ),
      rest(
        session.token,
        `/rest/v1/vault_devices?user_id=eq.${encodeURIComponent(session.userId)}` +
          `&select=device_id,label,key_version,last_seen_at&order=last_seen_at.desc`,
      ),
    ]);
    if (wraps.status !== 200 || devices.status !== 200) {
      return res.status(503).json({ error: "The keyring is temporarily unavailable.", code: "sync_unavailable" });
    }
    return res.json({
      wraps: (wraps.body || []).map((row: any) => ({
        method: row.method,
        keyVersion: row.key_version,
        wrapped: row.wrapped,
        ...(row.kdf ? { kdf: row.kdf } : {}),
      })),
      devices: (devices.body || []).map((row: any) => ({
        deviceId: row.device_id,
        label: row.label,
        keyVersion: row.key_version,
        lastSeenAt: row.last_seen_at,
      })),
    });
  } catch {
    return res.status(503).json({ error: "The keyring is temporarily unavailable.", code: "sync_unavailable" });
  }
});

router.post("/keyring", async (req: Request, res: Response) => {
  const session = sessionFor(req, res);
  if (!session) return;
  res.setHeader("Cache-Control", "no-store");
  const invalid = validateKeyring(req.body);
  if (invalid) return res.status(400).json({ error: invalid, code: "invalid_payload" });

  try {
    const wraps = await rest(
      session.token,
      "/rest/v1/vault_key_wraps?on_conflict=user_id,method,key_version",
      {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify(
          req.body.wraps.map((wrap: any) => ({
            user_id: session.userId,
            method: wrap.method,
            key_version: wrap.keyVersion,
            wrapped: wrap.wrapped,
            kdf: wrap.kdf ?? null,
            updated_at: new Date().toISOString(),
          })),
        ),
      },
    );
    const device = await rest(
      session.token,
      "/rest/v1/vault_devices?on_conflict=user_id,device_id",
      {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({
          user_id: session.userId,
          device_id: req.body.deviceId,
          label: String(req.body.label || "This device").slice(0, 80),
          key_version: req.body.keyVersion,
          last_seen_at: new Date().toISOString(),
        }),
      },
    );
    if (wraps.status >= 300 || device.status >= 300) {
      return res.status(503).json({ error: "The keyring could not be saved.", code: "sync_unavailable" });
    }
    return res.json({ ok: true });
  } catch {
    return res.status(503).json({ error: "The keyring could not be saved.", code: "sync_unavailable" });
  }
});

router.all("*", (_req: Request, res: Response) => {
  res.setHeader("Allow", "GET, POST");
  return res.status(404).json({ error: "Unknown sync route.", code: "not_found" });
});

export default router;
