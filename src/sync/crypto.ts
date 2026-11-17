/**
 * Versioned client-side encryption for synchronised personal records.
 *
 * Format v1 (`pbj-record-v1`):
 *   { v: 1, alg: "A256GCM", iv: base64url(12 bytes), ct: base64url(ciphertext+tag) }
 *
 * AES-256-GCM is provided by Web Crypto. The 16-byte authentication tag is
 * appended to the ciphertext by the browser, so `ct` always includes it.
 * AAD binds a record to its owner, collection, record id and key version; a
 * ciphertext moved to another record or user fails to decrypt.
 *
 * This module never stores or logs keys. A data-encryption key (DEK) is random
 * per user and only wrapped by a recovery key and/or an explicit encryption
 * passphrase. Account/Supabase passwords are not used here.
 */

export const RECORD_FORMAT_VERSION = 1 as const;
export const KEY_FORMAT_VERSION = 1 as const;
export const ALGORITHM = "A256GCM" as const;
export const IV_BYTES = 12;
export const SALT_BYTES = 16;
export const KDF_ITERATIONS = 600_000;

export interface EncryptedPayload {
  v: typeof RECORD_FORMAT_VERSION;
  alg: typeof ALGORITHM;
  iv: string;
  ct: string;
}

export class SyncCryptoError extends Error {
  constructor(
    message: string,
    readonly code:
      | "invalid_format"
      | "unsupported_version"
      | "decryption_failed"
      | "invalid_recovery_key"
      | "invalid_passphrase",
  ) {
    super(message);
    this.name = "SyncCryptoError";
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const bytesToBase64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export const base64UrlToBytes = (value: string): Uint8Array => {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new SyncCryptoError("Invalid base64url data", "invalid_format");
  }
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  let binary = "";
  try {
    binary = atob(padded);
  } catch {
    throw new SyncCryptoError("Invalid base64url data", "invalid_format");
  }
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
};

const aadBytes = (aad: string): Uint8Array => encoder.encode(aad);

export const recordAad = (input: {
  userId: string;
  collection: string;
  recordId: string;
  keyVersion: number;
}): string =>
  `pbj-record-v1|${input.userId}|${input.collection}|${input.recordId}|k${input.keyVersion}`;

export const wrapAad = (method: "recovery" | "passphrase", keyVersion: number): string =>
  `pbj-keywrap-v1|${method}|k${keyVersion}`;

type EnvelopeLike = Partial<EncryptedPayload> | null | undefined;

export const parseEnvelope = (value: unknown): EncryptedPayload => {
  if (!value || typeof value !== "object") {
    throw new SyncCryptoError("Encrypted payload is not an object", "invalid_format");
  }
  const envelope = value as EnvelopeLike;
  if (envelope.v !== RECORD_FORMAT_VERSION) {
    throw new SyncCryptoError("Unsupported encryption format version", "unsupported_version");
  }
  if (envelope.alg !== ALGORITHM) {
    throw new SyncCryptoError("Unsupported encryption algorithm", "invalid_format");
  }
  if (typeof envelope.iv !== "string" || typeof envelope.ct !== "string") {
    throw new SyncCryptoError("Encrypted payload is missing iv or ciphertext", "invalid_format");
  }
  const iv = base64UrlToBytes(envelope.iv);
  const ct = base64UrlToBytes(envelope.ct);
  if (iv.length !== IV_BYTES) {
    throw new SyncCryptoError("Invalid nonce length", "invalid_format");
  }
  if (ct.length < 16) {
    throw new SyncCryptoError("Ciphertext is truncated", "invalid_format");
  }
  return { v: RECORD_FORMAT_VERSION, alg: ALGORITHM, iv: envelope.iv, ct: envelope.ct };
};

export const generateDataKey = async (): Promise<CryptoKey> =>
  crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);

export const exportDataKey = async (key: CryptoKey): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.exportKey("raw", key));

export const importDataKey = async (raw: Uint8Array): Promise<CryptoKey> => {
  if (raw.length !== 32) throw new SyncCryptoError("Data key must be 32 bytes", "invalid_format");
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
};

const encryptBytes = async (key: CryptoKey, plain: Uint8Array, aad: string): Promise<EncryptedPayload> => {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aadBytes(aad), tagLength: 128 },
    key,
    plain,
  );
  return {
    v: RECORD_FORMAT_VERSION,
    alg: ALGORITHM,
    iv: bytesToBase64Url(iv),
    ct: bytesToBase64Url(new Uint8Array(cipher)),
  };
};

const decryptBytes = async (key: CryptoKey, value: unknown, aad: string): Promise<Uint8Array> => {
  const envelope = parseEnvelope(value);
  const iv = base64UrlToBytes(envelope.iv);
  const ct = base64UrlToBytes(envelope.ct);
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: aadBytes(aad), tagLength: 128 },
      key,
      ct,
    );
    return new Uint8Array(plain);
  } catch {
    throw new SyncCryptoError("Could not decrypt: wrong key or tampered data", "decryption_failed");
  }
};

export const encryptRecord = async (
  key: CryptoKey,
  value: unknown,
  aad: string,
): Promise<EncryptedPayload> => encryptBytes(key, encoder.encode(JSON.stringify(value)), aad);

export const decryptRecord = async <T>(
  key: CryptoKey,
  value: unknown,
  aad: string,
): Promise<T> => {
  const plain = await decryptBytes(key, value, aad);
  try {
    return JSON.parse(decoder.decode(plain)) as T;
  } catch {
    throw new SyncCryptoError("Decrypted record is not valid JSON", "invalid_format");
  }
};

export const wrapDataKey = async (
  dataKey: CryptoKey,
  kek: CryptoKey,
  method: "recovery" | "passphrase",
  keyVersion: number,
): Promise<EncryptedPayload> =>
  encryptBytes(kek, await exportDataKey(dataKey), wrapAad(method, keyVersion));

/** Re-wrap an existing wrapped DEK without exporting it to a JS CryptoKey. */
export const rewrapDataKey = async (
  wrapped: unknown,
  oldKek: CryptoKey,
  newKek: CryptoKey,
  oldMethod: "recovery" | "passphrase",
  newMethod: "recovery" | "passphrase",
  keyVersion: number,
): Promise<EncryptedPayload> => {
  const raw = await decryptBytes(oldKek, wrapped, wrapAad(oldMethod, keyVersion));
  return encryptBytes(newKek, raw, wrapAad(newMethod, keyVersion));
};

export const unwrapDataKey = async (
  wrapped: unknown,
  kek: CryptoKey,
  method: "recovery" | "passphrase",
  keyVersion: number,
): Promise<CryptoKey> => {
  const raw = await decryptBytes(kek, wrapped, wrapAad(method, keyVersion));
  return importDataKey(raw);
};

/** Derive a KEK from an explicit encryption passphrase, never the login password. */
export const derivePassphraseKey = async (
  passphrase: string,
  salt: Uint8Array,
  iterations: number = KDF_ITERATIONS,
): Promise<CryptoKey> => {
  if (passphrase.length < 12) {
    throw new SyncCryptoError("Encryption passphrase is too short", "invalid_passphrase");
  }
  const material = await crypto.subtle.importKey("raw", encoder.encode(passphrase), "PBKDF2", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
};

export interface RecoveryKeyMaterial {
  /** Human-facing key, shown once. Treat as a secret. */
  text: string;
  bytes: Uint8Array;
}

const RECOVERY_PREFIX = "PBJ1";

const checksumOf = async (value: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest).slice(0, 4), (b) => b.toString(16).padStart(2, "0")).join("");
};

export const generateRecoveryKey = async (): Promise<RecoveryKeyMaterial> => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const body = bytesToBase64Url(bytes);
  const checksum = await checksumOf(body);
  // Base64URL already contains `-`; grouping it with more hyphens would make
  // the body ambiguous, so the key stays one unbroken 43-character segment.
  return { text: `${RECOVERY_PREFIX}-${body}-${checksum}`, bytes };
};

export const parseRecoveryKey = async (text: string): Promise<Uint8Array> => {
  const compact = text.trim().replace(/\s+/g, "");
  if (!compact.startsWith(`${RECOVERY_PREFIX}-`)) {
    throw new SyncCryptoError("Recovery key format is not valid", "invalid_recovery_key");
  }
  // Base64URL bodies may themselves contain `-`, so split at the last hyphen
  // rather than using a greedy regex that can strip a legitimate trailing one.
  const rest = compact.slice(RECOVERY_PREFIX.length + 1);
  const separator = rest.lastIndexOf("-");
  const body = separator > 0 ? rest.slice(0, separator) : "";
  const checksum = separator > 0 ? rest.slice(separator + 1) : "";
  if (!body || !/^[A-Za-z0-9_-]+$/.test(body) || !/^[0-9a-f]{8}$/.test(checksum)) {
    throw new SyncCryptoError("Recovery key format is not valid", "invalid_recovery_key");
  }
  if ((await checksumOf(body)) !== checksum) {
    throw new SyncCryptoError("Recovery key checksum does not match", "invalid_recovery_key");
  }
  const bytes = base64UrlToBytes(body);
  if (bytes.length !== 32) throw new SyncCryptoError("Recovery key is the wrong length", "invalid_recovery_key");
  return bytes;
};

export const recoveryKeyToKek = async (text: string): Promise<CryptoKey> => {
  const bytes = await parseRecoveryKey(text);
  return crypto.subtle.importKey("raw", bytes, { name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
};
