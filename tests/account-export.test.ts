/**
 * Account export document tests.
 *
 * The builder is pure, so every category, warning and secret-stripping rule is
 * checked here without a browser or a database. Run with: npm run export:test
 */

import { buildAccountExport, type ExportInput } from "../src/lib/export";
import { storage } from "../src/lib/storage";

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

const allCollections = () =>
  Object.fromEntries(Object.values(storage.key).map((key) => [key, [] as unknown[]])) as Record<string, unknown[]>;

const serverPayload = () => ({
  format: "pbj-account-export-v1",
  exportedAt: "2026-11-19T10:00:00.000Z",
  account: {
    id: "11111111-2222-4333-8444-555555555555",
    email: "pbj.stage86.export@example.test",
    name: "Export Tester",
    createdAt: "2026-11-01T00:00:00.000Z",
    emailVerified: true,
  },
  profile: { id: "11111111-2222-4333-8444-555555555555", display_name: "Export Tester", age_band: "adult", settings: { theme: "beige" } },
  subscription: { plan: "free", status: "active" },
  wallet: { plan: "free", balance: 100 },
  creditTransactions: [] as unknown[],
  creditRequests: [] as unknown[],
  aiUsageEvents: [] as unknown[],
  aiUsageDaily: [] as unknown[],
  billingAliases: [] as unknown[],
  legacyCreditImports: [] as unknown[],
  vaultRecords: { note: "Ciphertext only.", records: [] as unknown[] },
});

const baseInput = (overrides: Partial<ExportInput> = {}): ExportInput => ({
  serverPayload: serverPayload(),
  vault: { unlocked: true, collections: allCollections() },
  sync: { unlocked: false, records: null, error: null },
  preferences: { structure: { theme: "beige", textSize: "large" }, customMoods: null, customFactors: null },
  ...overrides,
});

// ------------------------------------------------------------ complete export
{
  const collections = allCollections();
  collections.serene_journal_entries = [
    { id: "entry-1", title: "Morning pages", body: "synthetic journal body", mood: "calm", createdAt: "2026-11-02T08:00:00.000Z" },
    { id: "entry-2", title: "Evening", body: "second synthetic entry", mood: "tired", createdAt: "2026-11-02T21:00:00.000Z" },
  ];
  collections.serene_tasks = [{ id: "task-1", title: "Walk", done: false }];
  const result = buildAccountExport(baseInput({ vault: { unlocked: true, collections } }));
  const doc = JSON.parse(result.text);

  check("a complete export reports no warnings", result.complete && result.warnings.length === 0, result.warnings);
  check("the format from the server is preserved", doc.format === "pbj-account-export-v1");
  check("every vault collection is present with a count", Object.values(storage.key).every((key) => key in doc.localData.counts));
  check("journal entries are included with their content", doc.localData.counts.serene_journal_entries === 2
    && doc.localData.collections.serene_journal_entries[0].title === "Morning pages"
    && doc.localData.collections.serene_journal_entries[0].body === "synthetic journal body");
  check("dates and ids survive unchanged", doc.localData.collections.serene_journal_entries[1].createdAt === "2026-11-02T21:00:00.000Z"
    && doc.localData.collections.serene_journal_entries[1].id === "entry-2");
  check("empty collections are kept as empty arrays with a zero count", Array.isArray(doc.localData.collections.serene_meals)
    && doc.localData.counts.serene_meals === 0);
  check("the vault record total is summed", doc.localData.recordCount === 3);
  check("preferences are included", doc.preferences.structure.theme === "beige" && doc.preferences.customMoods === null);
  check("sync is documented as not unlocked, without a warning", doc.decryptedPersonalData.included === false
    && /not unlocked/i.test(doc.decryptedPersonalData.reason) && result.complete);
  check("the manifest lists the sections and the completeness flag", doc.manifest.complete === true
    && doc.manifest.sections.includes("localData")
    && doc.manifest.sections.includes("decryptedPersonalData")
    && doc.manifest.sections.includes("vaultRecords"));
}

// ------------------------------------------------------------- decrypted sync
{
  const result = buildAccountExport(
    baseInput({
      sync: {
        unlocked: true,
        records: [{ collection: "serene_journal_entries", recordId: "entry-1", value: { id: "entry-1", title: "Morning pages" } }],
        error: null,
      },
    }),
  );
  const doc = JSON.parse(result.text);
  check("unlocked sync records are included decrypted", doc.decryptedPersonalData.included === true
    && doc.decryptedPersonalData.recordCount === 1
    && doc.decryptedPersonalData.records[0].value.title === "Morning pages");
  check("an unlocked sync export stays complete", result.complete, result.warnings);
}

// --------------------------------------------------------------- locked vault
{
  const result = buildAccountExport(baseInput({ vault: { unlocked: false, collections: null } }));
  const doc = JSON.parse(result.text);
  check("a locked vault is reported as excluded", doc.localData.included === false && doc.localData.collections === null);
  check("a locked vault export is not reported as complete", result.complete === false && result.warnings.length === 1);
  check("a locked vault export carries no journal plaintext", !/synthetic journal body/.test(result.text));
  check("the manifest reflects the incomplete export", doc.manifest.complete === false && /locked/.test(doc.localData.reason));
}

// ------------------------------------------------------------ decryption error
{
  const result = buildAccountExport(
    baseInput({ sync: { unlocked: true, records: null, error: "Could not decrypt: wrong key" } }),
  );
  const doc = JSON.parse(result.text);
  check("a decryption failure is surfaced, not swallowed", doc.decryptedPersonalData.included === false
    && /could not be decrypted/i.test(doc.decryptedPersonalData.reason));
  check("a decryption failure marks the export incomplete", result.complete === false
    && result.warnings.some((warning) => /could not be decrypted/i.test(warning)));
}

// -------------------------------------------------------------------- secrets
{
  const payload = serverPayload() as any;
  payload.authHash = "bcrypt-hash-value";
  payload.account.password = "account-password";
  payload.account.salt = "salt-value";
  payload.account.check = "check-value";
  payload.sessionToken = "session-token-value";
  payload.account.access_token = "access-token-value";
  payload.wallet.dek = "dek-value";
  payload.wallet.recoveryKey = "PBJ1-should-not-appear";
  payload.profile.api_key = "service-key-value";

  const collections = allCollections();
  collections.serene_passwords = [{ id: "pw-1", label: "Bank", password: "user-owned-secret", username: "me" }];
  const result = buildAccountExport(baseInput({ serverPayload: payload, vault: { unlocked: true, collections } }));
  const text = result.text;

  check("server-side credential fields are stripped", !text.includes("bcrypt-hash-value")
    && !text.includes("account-password")
    && !text.includes("salt-value")
    && !text.includes("check-value")
    && !text.includes("session-token-value")
    && !text.includes("access-token-value")
    && !text.includes("dek-value")
    && !text.includes("PBJ1-should-not-appear")
    && !text.includes("service-key-value"));
  check("the user's own password-list entry is preserved as their data", text.includes("user-owned-secret"));
  check("no local account or vault key material is referenced", !/serene\.accounts\.v1|serene\.session\.v1|serene\.vault\.v1/.test(text));
}

// --------------------------------------------------------------- shape checks
{
  const result = buildAccountExport(baseInput());
  const doc = JSON.parse(result.text);
  check("the document is valid, indented JSON", result.text.includes('\n  "format"') && typeof doc === "object");
  check("the server's exportedAt is preserved", doc.exportedAt === "2026-11-19T10:00:00.000Z");
  check("profile age band and settings from the server survive", doc.profile.age_band === "adult" && doc.profile.settings.theme === "beige");
  check("the earlier sections are untouched", Array.isArray(doc.creditTransactions)
    && Array.isArray(doc.aiUsageEvents)
    && doc.vaultRecords.note === "Ciphertext only.");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
