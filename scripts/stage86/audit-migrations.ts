/**
 * Static Stage 8.6 migration review.
 *
 * Reads the SQL only. It does not connect to Supabase, apply a migration or
 * require credentials. This is a preflight for the disposable project review.
 */

import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const MIGRATION_DIR = path.join(ROOT, "supabase", "migrations");
const ROLLBACK_DIR = path.join(ROOT, "supabase", "rollback");
const EXPECTED = [
  "20261103000100_schema.sql",
  "20261103000200_seed.sql",
  "20261103000300_functions.sql",
  "20261103000400_rls.sql",
  "20261104000100_phase3_admin_security.sql",
  "20261104000200_phase5_credits.sql",
  "20261104000300_phase6_admin_overview.sql",
  "20261104000400_phase6_usage_analytics.sql",
  "20261104000500_phase6_credit_management.sql",
  "20261110000100_revoke_unnecessary_privileges.sql",
  "20261110000200_audit_log_account_deletion.sql",
  "20261110000300_revoke_maintain.sql",
  "20261117000100_personal_data_sync.sql",
  "20261118000100_harden_privilege_defaults.sql",
  "20261119000100_device_revocation.sql",
  "20261214000100_account_recovery.sql",
];
const NEW_TABLES = ["vault_key_wraps", "vault_devices", "vault_sync_operations"];
const SYNC_MIGRATION = "20261117000100_personal_data_sync.sql";
const HARDENING_MIGRATION = "20261118000100_harden_privilege_defaults.sql";

let passed = 0;
let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed += 1;
    console.log(`  ok  ${name}`);
  } else {
    failed += 1;
    console.error(`FAIL  ${name}${detail === undefined ? "" : ` :: ${String(detail)}`}`);
  }
};

const read = (file: string) => fs.readFileSync(file, "utf8");
const files = fs.existsSync(MIGRATION_DIR)
  ? fs.readdirSync(MIGRATION_DIR).filter((name) => name.endsWith(".sql")).sort()
  : [];

check("migration directory exists", files.length > 0);
check("migration filenames match the reviewed sequence", JSON.stringify(files) === JSON.stringify(EXPECTED), files);
check(
  "migration timestamps are unique and increasing",
  new Set(files.map((name) => name.slice(0, 14))).size === files.length &&
    files.every((name, index) => index === 0 || name > files[index - 1]),
);

const allSql = files.map((name) => ({ name, sql: read(path.join(MIGRATION_DIR, name)) }));
const sync = allSql.find((entry) => entry.name === SYNC_MIGRATION);
const syncSql = sync?.sql || "";

check("the sync migration is present", Boolean(sync));
check("the sync migration follows the existing schema", EXPECTED.indexOf(sync?.name || "") === 12);
check("the sync migration is additive", !/drop\s+table/i.test(syncSql));
check("the sync migration is idempotent for its tables", (syncSql.match(/create table if not exists/gi) || []).length === 3);
check("the sync migration creates three tables", (syncSql.match(/create table/gi) || []).length === 3);
check("the sync migration references auth.users with cascade", (syncSql.match(/references auth\.users \(id\) on delete cascade/gi) || []).length === 3);
check("the sync migration declares primary keys", (syncSql.match(/primary key/gi) || []).length === 3);
check("the sync migration enforces key versions", (syncSql.match(/key_version between 1 and 1000/gi) || []).length === 2);
check("the sync migration enforces operation revisions", /revision integer not null check \(revision > 0\)/i.test(syncSql));
check("the sync migration enables RLS on all new tables", (syncSql.match(/enable row level security/gi) || []).length === 3);
check("the sync migration declares ten owner policies", (syncSql.match(/create policy/gi) || []).length === 10);
check("the sync migration has no anon policy grant", !/create policy[\s\S]*?\bto\s+anon\b/i.test(syncSql));
check("the sync migration revokes anon access", (syncSql.match(/revoke all[\s\S]*?from anon/gi) || []).length === 3);
check("the sync migration does not create a SECURITY DEFINER function", !/security\s+definer/i.test(syncSql));
check("the sync migration does not alter vault_records", !/alter\s+table\s+public\.vault_records/i.test(syncSql));

const existingSchema = allSql.find((entry) => entry.name === EXPECTED[0])?.sql || "";
const existingRls = allSql.find((entry) => entry.name === "20261103000400_rls.sql")?.sql || "";
check("the existing schema defines vault_records", /create table if not exists public\.vault_records/i.test(existingSchema));
for (const column of ["collection", "record_id", "ciphertext", "revision", "client_updated_at", "deleted_at"]) {
  check(`vault_records keeps ${column}`, new RegExp(`^\\s*${column}\\s`, "mi").test(existingSchema));
}
check("vault_records keeps a per-user unique key", /unique \(user_id, collection, record_id\)/i.test(existingSchema));
check("vault_records keeps four owner policies", (existingRls.match(/create policy vault_records_/gi) || []).length === 4);
check("new sync tables and vault_records share the same auth.uid ownership convention", /auth\.uid\(\)\s*=\s*user_id/i.test(syncSql) && /user_id = \(select auth\.uid\(\)\)/i.test(existingRls));

const downName = `${SYNC_MIGRATION.replace(/\.sql$/, "")}.down.sql`;
const downPath = path.join(ROLLBACK_DIR, downName);
check("the sync migration has a rollback", fs.existsSync(downPath), downName);
if (fs.existsSync(downPath)) {
  const down = read(downPath);
  const dropOrder = [...down.matchAll(/drop table if exists public\.(\w+);/gi)].map((match) => match[1]);
  check("rollback drops the three new tables", JSON.stringify(dropOrder) === JSON.stringify([...NEW_TABLES].reverse()), dropOrder);
  check("rollback preserves vault_records", !/drop\s+table[^;]*vault_records/i.test(down));
}

// ---------------------------------------------------- migration 14 (privileges)
const hardening = allSql.find((entry) => entry.name === HARDENING_MIGRATION);
const hardeningSql = hardening?.sql || "";
const hardeningCode = hardeningSql.replace(/--[^\n]*/g, "");

check("the privilege-hardening migration is present", Boolean(hardening));
// Later migrations cannot rely on the hardening's blanket revokes, so each
// one is reviewed by name and must revoke its own functions (checked below).
const AFTER_HARDENING = ["20261119000100_device_revocation.sql", "20261214000100_account_recovery.sql"];
check(
  "only reviewed migrations follow the privilege hardening",
  JSON.stringify(EXPECTED.slice(EXPECTED.indexOf(HARDENING_MIGRATION) + 1)) === JSON.stringify(AFTER_HARDENING),
  EXPECTED,
);
check("the hardening migration is privilege-only", !/create\s+(table|function|policy|trigger|sequence)/i.test(hardeningSql));
check("the hardening migration destroys nothing", !/\bdrop\b/i.test(hardeningSql));
check(
  "the hardening migration revokes PUBLIC EXECUTE on existing functions",
  /revoke execute on all functions in schema public from public;/i.test(hardeningSql),
);
check(
  "the hardening migration revokes anon and authenticated EXECUTE",
  /revoke execute on all functions in schema public from anon, authenticated;/i.test(hardeningSql),
);
check(
  "the hardening migration rewrites the function default ACL for PUBLIC",
  /alter default privileges in schema public\s+revoke execute on functions from public;/i.test(hardeningSql),
);
check(
  "the hardening migration rewrites the function default ACL for anon and authenticated",
  /alter default privileges in schema public\s+revoke execute on functions from anon, authenticated;/i.test(hardeningSql),
);
check(
  "the hardening migration grants the service role explicitly",
  /grant execute on all functions in schema public to service_role;/i.test(hardeningSql),
);
check(
  "the only API-role function grant is is_admin()",
  (hardeningCode.match(/grant execute on function public\./gi) || []).length === 1 &&
    /grant execute on function public\.is_admin\(\) to authenticated;/i.test(hardeningCode),
);
check(
  "the hardening migration revokes existing sequence privileges",
  /revoke all on all sequences in schema public from anon, authenticated;/i.test(hardeningSql),
);
check(
  "the hardening migration rewrites the sequence default ACL",
  /alter default privileges in schema public\s+revoke all on sequences from anon, authenticated;/i.test(hardeningSql),
);
check(
  "the hardening migration removes the anon table default",
  /alter default privileges in schema public\s+revoke all on tables from anon;/i.test(hardeningSql),
);
check(
  "the hardening migration removes authenticated write defaults",
  /alter default privileges in schema public\s+revoke insert, update, delete on tables from authenticated;/i.test(hardeningSql),
);
check(
  "the hardening migration makes the sync ledger append-only",
  /revoke update, delete on public\.vault_sync_operations from authenticated;/i.test(hardeningSql),
);
check(
  "the hardening migration never grants anything to anon",
  !/grant[^;]*\bto\b[^;]*\banon\b/i.test(hardeningCode),
);

const hardeningDownPath = path.join(
  ROLLBACK_DIR,
  `${HARDENING_MIGRATION.replace(/\.sql$/, "")}.down.sql`,
);
check("the hardening migration has a rollback", fs.existsSync(hardeningDownPath), hardeningDownPath);
if (fs.existsSync(hardeningDownPath)) {
  const hardeningDown = read(hardeningDownPath);
  check(
    "the hardening rollback is marked unsafe",
    /unsafe/i.test(hardeningDown),
  );
  check(
    "the hardening rollback restores the function grants",
    /grant execute on all functions in schema public to anon, authenticated;/i.test(hardeningDown),
  );
  check(
    "the hardening rollback restores ledger UPDATE and DELETE",
    /grant update, delete on public\.vault_sync_operations to authenticated;/i.test(hardeningDown),
  );
}

for (const entry of allSql) {
  check(`${entry.name} is non-empty`, entry.sql.trim().length > 0);
  check(`${entry.name} has no obvious plaintext fixture`, !/insert into .*vault_records/i.test(entry.sql));
}

// Every CREATE FUNCTION outside the hardening file must pair with a PUBLIC
// revoke. A function's EXECUTE-to-PUBLIC grant cannot be removed by a default
// ACL, so this convention is the control that keeps new RPCs closed.
const revokedFunctions = new Set<string>();
for (const entry of allSql) {
  if (entry.name === HARDENING_MIGRATION) continue;
  const created = [...entry.sql.matchAll(/create or replace function public\.(\w+)/gi)].map((m) => m[1]);
  for (const name of entry.sql.matchAll(/revoke all on function public\.(\w+)/gi)) {
    revokedFunctions.add(name[1]);
  }
  const unrevoked = [...new Set(created)].filter((name) => !revokedFunctions.has(name));
  check(
    `${entry.name} revokes PUBLIC on every function it defines`,
    unrevoked.length === 0,
    unrevoked,
  );
}

console.log(`\nStage 8.6 migration audit: ${passed} passed, ${failed} failed.`);
console.log("No database connection was made. Apply nothing until the owner approves the disposable target.");
if (failed > 0) process.exitCode = 1;
