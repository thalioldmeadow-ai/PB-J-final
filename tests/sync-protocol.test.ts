/**
 * Wire-contract tests: only opaque envelopes and session-derived ownership.
 *
 * Run with: npm run sync:protocol:test
 */

import {
  MAX_PUSH_OPERATIONS,
  recordToWire,
  rowToSyncRecord,
  validatePushPayload,
} from "../src/sync/protocol";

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

const operation = {
  operationId: "0123456789abcdef0123456789abcdef",
  collection: "serene_journal_entries",
  recordId: "entry-1",
  ciphertext: {
    v: 1,
    alg: "A256GCM",
    iv: "AAAAAAAAAAAAAAAA",
    ct: "ciphertext-with-enough-length",
    keyVersion: 1,
  },
  encryptionVersion: 1,
  keyVersion: 1,
  baseRevision: 0,
  updatedAt: "2026-11-17T00:00:00.000Z",
  deletedAt: null,
};

const valid = validatePushPayload({ operations: [operation] });
check("a valid encrypted operation is accepted", valid.ok === true);
if (valid.ok) {
  check("the validated operation keeps no owner id", !("user_id" in valid.operations[0]));
  check("the wire payload strips extra envelope fields", Object.keys(valid.operations[0].ciphertext).sort().join(",") === "alg,ct,iv,v");
}

const owner = validatePushPayload({ operations: [{ ...operation, user_id: "attacker" }] });
check("a body-supplied owner id is rejected", owner.ok === false && owner.code === "untrusted_field");

const plaintext = validatePushPayload({
  operations: [{ ...operation, ciphertext: { title: "my private journal" } }],
});
check("plaintext in place of ciphertext is rejected", plaintext.ok === false);

const badIv = validatePushPayload({
  operations: [{ ...operation, ciphertext: { ...operation.ciphertext, iv: "short" } }],
});
check("a malformed nonce is rejected", badIv.ok === false);

const oversized = validatePushPayload({
  operations: [{ ...operation, ciphertext: { ...operation.ciphertext, ct: "A".repeat(100_000) } }],
});
check("an oversized record is rejected", oversized.ok === false && oversized.code === "too_large");

const badCollection = validatePushPayload({ operations: [{ ...operation, collection: "User Secrets!" }] });
check("an invalid collection name is rejected", badCollection.ok === false);

const badId = validatePushPayload({ operations: [{ ...operation, recordId: "../../etc/passwd" }] });
check("an invalid record id is rejected", badId.ok === false);

const tooMany = validatePushPayload({
  operations: Array.from({ length: MAX_PUSH_OPERATIONS + 1 }, () => operation),
});
check("too many operations in one batch are rejected", tooMany.ok === false && tooMany.code === "too_large");

const badRevision = validatePushPayload({ operations: [{ ...operation, baseRevision: -1 }] });
check("a negative base revision is rejected", badRevision.ok === false);

const badTime = validatePushPayload({ operations: [{ ...operation, updatedAt: "yesterday" }] });
check("an invalid client timestamp is rejected", badTime.ok === false);

const row = rowToSyncRecord({
  collection: "serene_tasks",
  record_id: "t1",
  ciphertext: { v: 1, alg: "A256GCM", iv: "AAAAAAAAAAAAAAAA", ct: "ciphertext-with-enough-length", keyVersion: 2 },
  revision: 4,
  client_updated_at: "2026-11-17T00:00:00.000Z",
  deleted_at: null,
});
check("a database row maps to an encrypted record", row?.keyVersion === 2 && row?.revision === 4);
const textRow = rowToSyncRecord({
  collection: "serene_tasks",
  record_id: "t2",
  ciphertext: JSON.stringify({
    v: 1,
    alg: "A256GCM",
    iv: "AAAAAAAAAAAAAAAA",
    ct: "ciphertext-with-enough-length",
    keyVersion: 3,
  }),
  revision: 2,
  client_updated_at: "2026-11-17T00:00:00.000Z",
  deleted_at: null,
});
check("a text-column JSON envelope is parsed", textRow?.keyVersion === 3 && textRow?.revision === 2);
check("a malformed database row is not rendered", rowToSyncRecord({ ...({} as any), ciphertext: { v: 9 } }) === null);
check("broken JSON text is not rendered", rowToSyncRecord({ ...({} as any), ciphertext: "{not json" }) === null);

if (row) {
  const wire = recordToWire(row);
  check("recordToWire preserves the key version", wire.keyVersion === 2 && wire.ct === row.ciphertext.ct);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
