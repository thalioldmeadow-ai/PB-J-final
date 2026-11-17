/**
 * Client-side encryption and envelope-key tests.
 *
 * Run with: npm run sync:crypto:test
 */

import {
  SyncCryptoError,
  decryptRecord,
  derivePassphraseKey,
  encryptRecord,
  generateDataKey,
  generateRecoveryKey,
  importDataKey,
  exportDataKey,
  parseRecoveryKey,
  recordAad,
  recoveryKeyToKek,
  unwrapDataKey,
  wrapDataKey,
} from "../src/sync/crypto";
import { addPassphraseWrap, createUserKeyring, unlockWithPassphrase, unlockWithRecoveryKey } from "../src/sync/keyring";

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    pass += 1;
    console.log(`  ok  ${name}`);
  } else {
    fail += 1;
    console.error(`FAIL  ${name}${detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
  }
};

const expectCode = async (name: string, action: () => Promise<unknown>, code: string) => {
  try {
    await action();
    check(name, false, "no error thrown");
  } catch (error) {
    check(name, error instanceof SyncCryptoError && error.code === code, error);
  }
};

const aad = recordAad({ userId: "user-a", collection: "serene_tasks", recordId: "r1", keyVersion: 1 });

const key = await generateDataKey();
const envelope = await encryptRecord(key, { title: "private", done: false }, aad);
const decrypted = await decryptRecord<{ title: string }>(key, envelope, aad);
check("round trip returns the original object", decrypted.title === "private");
check("envelope declares v1 and A256GCM", envelope.v === 1 && envelope.alg === "A256GCM", envelope);

const otherKey = await generateDataKey();
await expectCode("a wrong key fails", () => decryptRecord(otherKey, envelope, aad), "decryption_failed");

const tampered = { ...envelope, ct: `${envelope.ct.slice(0, -4)}AAAA` };
await expectCode("tampered ciphertext fails authentication", () => decryptRecord(key, tampered, aad), "decryption_failed");

const wrongAad = recordAad({ userId: "user-b", collection: "serene_tasks", recordId: "r1", keyVersion: 1 });
await expectCode("ciphertext moved to another user fails", () => decryptRecord(key, envelope, wrongAad), "decryption_failed");

await expectCode("invalid nonce length is rejected", () => decryptRecord(key, { ...envelope, iv: "AAAA" }, aad), "invalid_format");
await expectCode("truncated ciphertext is rejected", () => decryptRecord(key, { ...envelope, ct: "AAAA" }, aad), "invalid_format");
await expectCode("unsupported version is rejected", () => decryptRecord(key, { ...envelope, v: 2 }, aad), "unsupported_version");
await expectCode("unsupported algorithm is rejected", () => decryptRecord(key, { ...envelope, alg: "A128CBC" }, aad), "invalid_format");

// ----------------------------------------------------- recovery key wrapping
const keyring = await createUserKeyring();
check("keyring always creates a recovery key", /^PBJ1-/.test(keyring.recoveryKey), keyring.recoveryKey);
check("keyring exports a non-extractable data key", keyring.dataKey.extractable === false);

const recoveryWrap = keyring.wraps.find((wrap) => wrap.method === "recovery");
if (!recoveryWrap) throw new Error("missing recovery wrap");

// Recovery-key format and normalisation. These checks are deliberately
// separate from GCM authentication: a checksum only catches typos.
const generatedKeys = new Set<string>();
for (let i = 0; i < 50; i += 1) generatedKeys.add((await generateRecoveryKey()).text);
check("recovery keys use fresh 256-bit randomness", generatedKeys.size === 50);
check(
  "whitespace around and inside a recovery key is ignored",
  (await parseRecoveryKey(`  ${keyring.recoveryKey.slice(0, 8)} ${keyring.recoveryKey.slice(8)}  `)).length === 32,
);
await expectCode(
  "invalid characters in a recovery key are rejected",
  () => parseRecoveryKey(`${keyring.recoveryKey.slice(0, -1)}!`),
  "invalid_recovery_key",
);
await expectCode(
  "a truncated recovery key is rejected",
  () => parseRecoveryKey(keyring.recoveryKey.slice(0, -8)),
  "invalid_recovery_key",
);
await expectCode(
  "an uppercased recovery key is rejected as a different key",
  () => parseRecoveryKey(keyring.recoveryKey.toUpperCase()),
  "invalid_recovery_key",
);
const otherValidKey = await generateRecoveryKey();
await expectCode(
  "a different valid recovery key fails cryptographic authentication",
  () => unlockWithRecoveryKey(recoveryWrap, otherValidKey.text),
  "decryption_failed",
);

const unlocked = await unlockWithRecoveryKey(recoveryWrap, keyring.recoveryKey);
const firstEnvelope = await encryptRecord(keyring.dataKey, { note: "hello" }, aad);
const unlockedPlain = await decryptRecord<{ note: string }>(unlocked, firstEnvelope, aad);
check("recovery key unlocks the same DEK", unlockedPlain.note === "hello");

const wrongRecoveryKey = (await generateRecoveryKey()).text;
await expectCode(
  "a different recovery key cannot unlock the DEK",
  () => unlockWithRecoveryKey(recoveryWrap, wrongRecoveryKey),
  "decryption_failed",
);

const recoveryBytes = await parseRecoveryKey(keyring.recoveryKey);
check("recovery key is 32 bytes", recoveryBytes.length === 32);

// Base64URL can end a body with `-`; the parser must not mistake that for the
// separator before the checksum.
let hyphenEdge = await generateRecoveryKey();
for (let i = 0; i < 2000 && !hyphenEdge.text.slice(0, -9).endsWith("-"); i += 1) {
  hyphenEdge = await generateRecoveryKey();
}
check(
  "a recovery key whose body ends in a hyphen still parses",
  (await parseRecoveryKey(hyphenEdge.text)).length === 32,
);
const mistypedRecoveryKey = `${keyring.recoveryKey.slice(0, -1)}${keyring.recoveryKey.endsWith("0") ? "1" : "0"}`;
await expectCode(
  "a mistyped recovery key fails its checksum",
  () => parseRecoveryKey(mistypedRecoveryKey),
  "invalid_recovery_key",
);

// ------------------------------------------------- passphrase wrapping (opt-in)
const passphrase = "correct horse battery staple";
const passKeyring = await createUserKeyring(passphrase);
const passWrap = passKeyring.wraps.find((wrap) => wrap.method === "passphrase");
check("passphrase wrap stores only KDF metadata", passWrap?.kdf?.iterations === 600_000 && Boolean(passWrap.kdf?.salt));

if (passWrap) {
  const fromPass = await unlockWithPassphrase(passWrap, passphrase);
  const secret = await encryptRecord(passKeyring.dataKey, { value: 42 }, aad);
  check("passphrase unlocks the DEK", (await decryptRecord<{ value: number }>(fromPass, secret, aad)).value === 42);
  await expectCode(
    "a wrong passphrase fails",
    () => unlockWithPassphrase(passWrap, "this is not the right passphrase"),
    "decryption_failed",
  );
}

const extraWrap = await addPassphraseWrap(keyring, keyring.recoveryKey, "another explicit passphrase");
check("an additional passphrase wrap can be added", extraWrap.method === "passphrase");
const extraKey = await unlockWithPassphrase(extraWrap, "another explicit passphrase");
check("additional wrap unlocks the same key", (await decryptRecord<{ note: string }>(extraKey, firstEnvelope, aad)).note === "hello");

// The passphrase and recovery key are independent KEKs for the same DEK.
// Losing either one still leaves the other route usable; both depend on the
// user-held secret, not the account password.
const dualRecovery = passKeyring.wraps.find((wrap) => wrap.method === "recovery");
const dualPassphrase = passKeyring.wraps.find((wrap) => wrap.method === "passphrase");
if (!dualRecovery || !dualPassphrase) throw new Error("missing dual wraps");
const dualEnvelope = await encryptRecord(passKeyring.dataKey, { route: "dual" }, aad);
const viaRecovery = await unlockWithRecoveryKey(dualRecovery, passKeyring.recoveryKey);
const viaPassphrase = await unlockWithPassphrase(dualPassphrase, passphrase);
check(
  "recovery key alone decrypts the record",
  (await decryptRecord<{ route: string }>(viaRecovery, dualEnvelope, aad)).route === "dual",
);
check(
  "passphrase alone decrypts the same record",
  (await decryptRecord<{ route: string }>(viaPassphrase, dualEnvelope, aad)).route === "dual",
);
await expectCode(
  "a wrong recovery key does not affect the passphrase route",
  () => unlockWithRecoveryKey(dualRecovery, otherValidKey.text),
  "decryption_failed",
);
check(
  "the passphrase route still works after a failed recovery attempt",
  (await decryptRecord<{ route: string }>(viaPassphrase, dualEnvelope, aad)).route === "dual",
);

// ----------------------------------------------------------- key rotation
const rotatedKey = await generateDataKey();
const rotatedEnvelope = await encryptRecord(rotatedKey, { note: "rotated" }, aad);
check(
  "a rotated key does not decrypt old ciphertext",
  await decryptRecord(keyring.dataKey, rotatedEnvelope, aad).then(
    () => false,
    () => true,
  ),
);
const rotatedPlain = await decryptRecord<{ note: string }>(keyring.dataKey, firstEnvelope, aad);
const reencrypted = await encryptRecord(rotatedKey, rotatedPlain, aad);
check("re-encrypting with the new key preserves content", (await decryptRecord<{ note: string }>(rotatedKey, reencrypted, aad)).note === "hello");

// ------------------------------------------------------------- key wrapping
const passSalt = crypto.getRandomValues(new Uint8Array(16));
const passKek = await derivePassphraseKey("a long enough passphrase", passSalt);
const wrapSource = await generateDataKey();
const wrapSourceEnvelope = await encryptRecord(wrapSource, { note: "wrapped" }, aad);
const wrapped = await wrapDataKey(wrapSource, passKek, "passphrase", 1);
const unwrapped = await unwrapDataKey(wrapped, passKek, "passphrase", 1);
check(
  "wrap/unwrap preserves the key",
  (await decryptRecord<{ note: string }>(unwrapped, wrapSourceEnvelope, aad)).note === "wrapped",
);
await expectCode(
  "wrapped key AAD method mismatch fails",
  () => unwrapDataKey(wrapped, passKek, "recovery", 1),
  "decryption_failed",
);

const raw = await exportDataKey(wrapSource);
const imported = await importDataKey(raw);
check("exported raw key is 32 bytes and re-importable", raw.length === 32 && imported.extractable === false);
await expectCode("short raw key is rejected", () => importDataKey(new Uint8Array(16)), "invalid_format");

const recoveryKek = await recoveryKeyToKek(keyring.recoveryKey);
check("recovery KEK is importable", recoveryKek.type === "secret");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
