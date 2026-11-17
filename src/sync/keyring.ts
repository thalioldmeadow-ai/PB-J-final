/**
 * Envelope key management.
 *
 * One random 256-bit data-encryption key (DEK) encrypts every personal record.
 * The DEK is never stored in plaintext and never sent to Supabase. It is wrapped
 * separately for:
 *   - a one-time recovery key (always created), and
 *   - an optional explicit encryption passphrase (not the login password).
 *
 * New devices fetch the wrapped DEK and unwrap it with the recovery key or the
 * passphrase. The server only ever sees wrapped key material.
 */

import {
  EncryptedPayload,
  KEY_FORMAT_VERSION,
  KDF_ITERATIONS,
  SALT_BYTES,
  bytesToBase64Url,
  base64UrlToBytes,
  derivePassphraseKey,
  exportDataKey,
  generateDataKey,
  generateRecoveryKey,
  importDataKey,
  recoveryKeyToKek,
  rewrapDataKey,
  unwrapDataKey,
  wrapDataKey,
} from "./crypto";

export type KeyWrapMethod = "recovery" | "passphrase";

export interface PassphraseKdf {
  name: "PBKDF2-SHA256";
  salt: string;
  iterations: number;
}

export interface KeyWrap {
  method: KeyWrapMethod;
  keyVersion: number;
  wrapped: EncryptedPayload;
  kdf?: PassphraseKdf;
}

export interface UserKeyring {
  dataKey: CryptoKey;
  keyVersion: number;
  recoveryKey: string;
  wraps: KeyWrap[];
}

export const createUserKeyring = async (passphrase?: string): Promise<UserKeyring> => {
  const keyVersion = KEY_FORMAT_VERSION;
  const generated = await generateDataKey();
  const raw = await exportDataKey(generated);
  const dataKey = await importDataKey(raw);

  const recovery = await generateRecoveryKey();
  const recoveryKek = await recoveryKeyToKek(recovery.text);
  const recoveryWrap = await wrapDataKey(generated, recoveryKek, "recovery", keyVersion);

  const wraps: KeyWrap[] = [
    { method: "recovery", keyVersion, wrapped: recoveryWrap },
  ];

  if (passphrase) {
    const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
    const iterations = KDF_ITERATIONS;
    const passphraseKek = await derivePassphraseKey(passphrase, salt, iterations);
    wraps.push({
      method: "passphrase",
      keyVersion,
      wrapped: await wrapDataKey(generated, passphraseKek, "passphrase", keyVersion),
      kdf: { name: "PBKDF2-SHA256", salt: bytesToBase64Url(salt), iterations },
    });
  }

  return { dataKey, keyVersion, recoveryKey: recovery.text, wraps };
};

/**
 * Create a new DEK for an existing recovery key. Used for rotation: the user
 * keeps the same recovery key while records move to a new key version. Old
 * wraps stay in place so mixed-version records remain readable during the
 * resumable conversion.
 */
export const createRotatedKeyring = async (
  recoveryKey: string,
  keyVersion: number,
): Promise<{ dataKey: CryptoKey; keyVersion: number; wraps: KeyWrap[] }> => {
  if (!Number.isInteger(keyVersion) || keyVersion < 1 || keyVersion > 1000) {
    throw new Error("Invalid key version");
  }
  const generated = await generateDataKey();
  const raw = await exportDataKey(generated);
  const dataKey = await importDataKey(raw);
  const recoveryKek = await recoveryKeyToKek(recoveryKey);
  return {
    dataKey,
    keyVersion,
    wraps: [
      {
        method: "recovery",
        keyVersion,
        wrapped: await wrapDataKey(generated, recoveryKek, "recovery", keyVersion),
      },
    ],
  };
};

export const unlockWithRecoveryKey = async (wrap: KeyWrap, recoveryKey: string): Promise<CryptoKey> => {
  if (wrap.method !== "recovery") throw new Error("Not a recovery-key wrap");
  return unwrapDataKey(wrap.wrapped, await recoveryKeyToKek(recoveryKey), "recovery", wrap.keyVersion);
};

export const unlockWithPassphrase = async (wrap: KeyWrap, passphrase: string): Promise<CryptoKey> => {
  if (wrap.method !== "passphrase" || !wrap.kdf) throw new Error("Not a passphrase wrap");
  const salt = base64UrlToBytes(wrap.kdf.salt);
  const kek = await derivePassphraseKey(passphrase, salt, wrap.kdf.iterations);
  return unwrapDataKey(wrap.wrapped, kek, "passphrase", wrap.keyVersion);
};

/**
 * Wrap the current DEK for an additional method without exporting the DEK.
 * The recovery key is required to rewrap, so this cannot silently change the
 * user's key based on an unauthenticated session.
 */
export const addPassphraseWrap = async (
  keyring: Pick<UserKeyring, "wraps" | "keyVersion">,
  recoveryKey: string,
  passphrase: string,
): Promise<KeyWrap> => {
  const recoveryWrap = keyring.wraps.find((wrap) => wrap.method === "recovery");
  if (!recoveryWrap) throw new Error("Keyring has no recovery wrap to rewrap from");
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iterations = KDF_ITERATIONS;
  const passKek = await derivePassphraseKey(passphrase, salt, iterations);
  return {
    method: "passphrase",
    keyVersion: keyring.keyVersion,
    wrapped: await rewrapDataKey(
      recoveryWrap.wrapped,
      await recoveryKeyToKek(recoveryKey),
      passKek,
      "recovery",
      "passphrase",
      keyring.keyVersion,
    ),
    kdf: { name: "PBKDF2-SHA256", salt: bytesToBase64Url(salt), iterations },
  };
};
