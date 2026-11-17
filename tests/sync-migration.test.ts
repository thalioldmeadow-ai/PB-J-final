/**
 * Legacy local-data migration tests. Synthetic data only.
 *
 * Run with: npm run sync:migration:test
 */

import { EncryptedPayload } from "../src/sync/crypto";
import { MigrationItem, planLegacyMigration, runLegacyMigration } from "../src/sync/migration";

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

const envelope = (id: string): EncryptedPayload => ({
  v: 1,
  alg: "A256GCM",
  iv: "AAAAAAAAAAAAAAAA",
  ct: `encrypted-${id}-with-enough-length`,
});

const legacy = {
  serene_journal_entries: [
    { id: "j1", content: "private entry one" },
    { id: "j2", content: "private entry two" },
  ],
  serene_tasks: [{ id: "t1", title: "task" }],
  serene_settings: [{ theme: "dark" }],
  serene_lists: [],
  broken_room: "not-an-array",
};

// ------------------------------------------------------------- planning
const plan = planLegacyMigration(legacy);
check("all id-bearing items are planned", plan.items.filter((item) => item.collection === "serene_journal_entries").length === 2);
check("a collection without ids becomes one record", plan.items.some((item) => item.collection === "serene_settings"));
check("empty collections produce no records", !plan.items.some((item) => item.collection === "serene_lists"));
check("malformed collections are reported", plan.malformed.length === 1 && plan.malformed[0].collection === "broken_room");

const repeated = planLegacyMigration(legacy);
check(
  "planning twice produces identical record ids (idempotent)",
  JSON.stringify(plan.items.map((item) => `${item.collection}:${item.recordId}`)) ===
    JSON.stringify(repeated.items.map((item) => `${item.collection}:${item.recordId}`)),
);

const completed = new Set(plan.items.slice(0, 2).map((item) => `${item.collection}:${item.recordId}`));
const resumed = planLegacyMigration(legacy, completed);
check("completed records are skipped on resume", resumed.skipped.length === 2);
check("resume still plans the remaining records", resumed.items.length === plan.items.length - 2);

// -------------------------------------------------------- successful run
const uploaded = new Map<string, EncryptedPayload>();
const verified = new Set<string>();
const keyOf = (item: MigrationItem) => `${item.collection}:${item.recordId}`;

const success = await runLegacyMigration({
  plan,
  encrypt: async (item) => envelope(keyOf(item)),
  upload: async (item, ciphertext) => {
    if (!item.value || typeof item.value !== "object") throw new Error("bad value");
    uploaded.set(keyOf(item), ciphertext);
  },
  verify: async (item) => {
    const stored = uploaded.get(keyOf(item));
    if (!stored) return false;
    verified.add(keyOf(item));
    return true;
  },
});

check("successful migration completes", success.completed);
check("every planned item was encrypted", success.encrypted === plan.items.length);
check("every planned item was uploaded", success.uploaded === plan.items.length);
check("every planned item was verified", success.verified === plan.items.length);
check("migration did not alter the original data", legacy.serene_journal_entries.length === 2);
check("malformed records are preserved in the report", success.malformed.length === 1);

// ------------------------------------------------------- encryption failure
const encryptionFailure = await runLegacyMigration({
  plan,
  encrypt: async (item) => {
    if (item.recordId === "j2") throw new Error("encryption failed");
    return envelope(keyOf(item));
  },
  upload: async () => undefined,
  verify: async () => true,
});
check("an encryption failure prevents completion", !encryptionFailure.completed);
check("an encryption failure is reported", encryptionFailure.errors.some((error) => error.recordId === "j2"));
check("other records still migrate", encryptionFailure.uploaded === plan.items.length - 1);

// ----------------------------------------------------------- upload failure
const uploadFailure = await runLegacyMigration({
  plan,
  encrypt: async (item) => envelope(keyOf(item)),
  upload: async (item) => {
    if (item.recordId === "t1") throw new Error("network down");
  },
  verify: async () => true,
});
check("an upload failure prevents completion", !uploadFailure.completed);
check("failed uploads are reported", uploadFailure.errors.some((error) => error.recordId === "t1"));
check("failed records are not counted as uploaded", uploadFailure.uploaded === plan.items.length - 1);

// ------------------------------------------------------- verification failure
const verifyFailure = await runLegacyMigration({
  plan,
  encrypt: async (item) => envelope(keyOf(item)),
  upload: async () => undefined,
  verify: async (item) => item.recordId !== "j1",
});
check("a verification failure prevents completion", !verifyFailure.completed);
check("unverified records are reported", verifyFailure.errors.some((error) => error.recordId === "j1"));
check("verified count excludes the failed record", verifyFailure.verified === plan.items.length - 1);

// -------------------------------------------------------------- malformed
const onlyMalformed = planLegacyMigration({ broken: { not: "an array" } });
check("malformed input yields no uploadable records", onlyMalformed.items.length === 0);
check("malformed input is preserved in the plan", onlyMalformed.malformed.length === 1);

// ------------------------------------------------ retry after interruption
const resumePlan = planLegacyMigration(legacy, new Set(uploaded.keys()));
const retry = await runLegacyMigration({
  plan: resumePlan,
  encrypt: async (item) => envelope(keyOf(item)),
  upload: async () => undefined,
  verify: async () => true,
});
check("a completed retry has no pending items", retry.uploaded === 0 && retry.completed && resumePlan.items.length === 0);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
