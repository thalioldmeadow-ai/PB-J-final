/**
 * Key rotation tests: mixed versions, interruption, failed conversion and
 * recovery-key stability. Synthetic data only.
 *
 * Run with: npm run sync:rotation:test
 */

import { decryptRecord, encryptRecord, recordAad, type EncryptedPayload } from "../src/sync/crypto";
import { createRotatedKeyring, createUserKeyring, unlockWithRecoveryKey } from "../src/sync/keyring";
import { reencryptRecords, type RotationRecord } from "../src/sync/rotation";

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

const userId = "rotation-user";
const aad = (recordId: string, keyVersion: number) =>
  recordAad({ userId, collection: "serene_journal_entries", recordId, keyVersion });

// ------------------------------------------------------- keyring rotation
const original = await createUserKeyring();
const originalWrap = original.wraps.find((wrap) => wrap.method === "recovery");
if (!originalWrap) throw new Error("missing original recovery wrap");
const originalEnvelope = await encryptRecord(original.dataKey, { text: "old" }, aad("old", 1));

const rotated = await createRotatedKeyring(original.recoveryKey, 2);
const rotatedWrap = rotated.wraps.find((wrap) => wrap.method === "recovery");
if (!rotatedWrap) throw new Error("missing rotated recovery wrap");
const rotatedEnvelope = await encryptRecord(rotated.dataKey, { text: "new" }, aad("new", 2));

check("rotation creates a new key version", rotated.keyVersion === 2);
check(
  "the old key still decrypts old-version records",
  (await decryptRecord<{ text: string }>(original.dataKey, originalEnvelope, aad("old", 1))).text === "old",
);
check(
  "the new recovery wrap unlocks the new key",
  (await decryptRecord<{ text: string }>(await unlockWithRecoveryKey(rotatedWrap, original.recoveryKey), rotatedEnvelope, aad("new", 2))).text === "new",
);
check(
  "the same recovery key unlocks the old wrap",
  (await decryptRecord<{ text: string }>(await unlockWithRecoveryKey(originalWrap, original.recoveryKey), originalEnvelope, aad("old", 1))).text === "old",
);
check(
  "the old key cannot read new-version records",
  await decryptRecord(original.dataKey, rotatedEnvelope, aad("new", 2)).then(
    () => false,
    () => true,
  ),
);
check(
  "the new key cannot read old-version records",
  await decryptRecord(rotated.dataKey, originalEnvelope, aad("old", 1)).then(
    () => false,
    () => true,
  ),
);

// ------------------------------------------------------ resumable re-encrypt
const keyVersion = (record: RotationRecord) => record.keyVersion;
const records: RotationRecord[] = [
  {
    collection: "serene_journal_entries",
    recordId: "r1",
    ciphertext: { v: 1, alg: "A256GCM", iv: "AAAAAAAAAAAAAAAA", ct: "one" },
    keyVersion: 1,
    deletedAt: null,
  },
  {
    collection: "serene_journal_entries",
    recordId: "r2",
    ciphertext: { v: 1, alg: "A256GCM", iv: "AAAAAAAAAAAAAAAA", ct: "two" },
    keyVersion: 1,
    deletedAt: null,
  },
  {
    collection: "serene_journal_entries",
    recordId: "r3",
    ciphertext: { v: 1, alg: "A256GCM", iv: "AAAAAAAAAAAAAAAA", ct: "already-new" },
    keyVersion: 2,
    deletedAt: null,
  },
];
const queued = new Map<string, EncryptedPayload>();
const first = await reencryptRecords({
  records,
  targetKeyVersion: 2,
  decrypt: async (record) => ({ id: record.recordId, value: record.ciphertext.ct }),
  encrypt: async (record, value) => ({
    v: 1,
    alg: "A256GCM",
    iv: "BBBBBBBBBBBBBBBB",
    ct: `new:${(value as { value: string }).value}`,
  }),
  queue: async (record, ciphertext) => {
    if (record.recordId === "r2") throw new Error("interrupted");
    queued.set(record.recordId, ciphertext);
  },
});
check("mixed versions are re-encrypted", first.converted === 1);
check("already-current records are skipped", first.skipped === 1);
check("an interrupted conversion reports the failed record", first.failures.length === 1 && first.failures[0].recordId === "r2");
check("an interrupted conversion is not complete", !first.completed);
check("successful records were queued under the new key", queued.get("r1")?.ct === "new:one");

const second = await reencryptRecords({
  records: [records[1]],
  targetKeyVersion: 2,
  decrypt: async (record) => ({ id: record.recordId, value: record.ciphertext.ct }),
  encrypt: async (_record, value) => ({
    v: 1,
    alg: "A256GCM",
    iv: "CCCCCCCCCCCCCCCC",
    ct: `resumed:${(value as { value: string }).value}`,
  }),
  queue: async (record, ciphertext) => {
    queued.set(record.recordId, ciphertext);
  },
});
check("resuming converts the remaining record", second.converted === 1 && second.completed);
check("resumed content is preserved", queued.get("r2")?.ct === "resumed:two");

// ------------------------------------------------------- failed conversion
const decryptionFailure = await reencryptRecords({
  records: [records[0]],
  targetKeyVersion: 2,
  decrypt: async () => {
    throw new Error("wrong key");
  },
  encrypt: async () => {
    throw new Error("must not run");
  },
  queue: async () => {
    throw new Error("must not run");
  },
});
check("a failed decryption is reported", decryptionFailure.failures.length === 1 && !decryptionFailure.completed);
check(
  "a failed decryption never queues a record",
  decryptionFailure.converted === 0 && decryptionFailure.failures[0].error.includes("decrypt"),
);

const encryptionFailure = await reencryptRecords({
  records: [records[0]],
  targetKeyVersion: 2,
  decrypt: async () => ({ ok: true }),
  encrypt: async () => {
    throw new Error("encryption failed");
  },
  queue: async () => {
    throw new Error("must not run");
  },
});
check("a failed re-encryption is reported", encryptionFailure.failures.length === 1 && !encryptionFailure.completed);
check(
  "a failed re-encryption never queues a record",
  encryptionFailure.converted === 0 && encryptionFailure.failures[0].error.includes("encrypt"),
);

// --------------------------------------------------------------- no-op case
const noop = await reencryptRecords({
  records: records.filter((record) => keyVersion(record) === 2),
  targetKeyVersion: 2,
  decrypt: async () => {
    throw new Error("must not run");
  },
  encrypt: async () => {
    throw new Error("must not run");
  },
  queue: async () => {
    throw new Error("must not run");
  },
});
check("a fully rotated set is a completed no-op", noop.converted === 0 && noop.skipped === 1 && noop.completed);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
