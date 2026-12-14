/**
 * Public-schema inventory tests.
 *
 * The replay is the expectation for the hosted audit, so it must be complete and
 * the comparison must actually detect drift. These checks run on an embedded
 * PostgreSQL-compatible engine and never touch Supabase.
 */

import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { diffSchema, replaySchema, snapshotPublicSchema, type SchemaSnapshot } from "../scripts/schema-catalog";

let passed = 0;
let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed += 1;
    console.log(`  ok  ${name}`);
  } else {
    failed += 1;
    console.error(`FAIL  ${name}${detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
  }
};

const emptySnapshot = (overrides: Partial<SchemaSnapshot> = {}): SchemaSnapshot => ({
  tables: [],
  columns: [],
  constraints: [],
  indexes: [],
  functions: [],
  triggers: [],
  sequences: [],
  ...overrides,
});

try {
  const { snapshot, files } = await replaySchema();
  check("the full migration chain replays", files.length === 16, files.length);

  check("the replay has the 25 public tables", snapshot.tables.length === 25, snapshot.tables);
  check("the replay captures every column", snapshot.columns.length >= 150, snapshot.columns.length);
  check(
    "the replay captures foreign keys with delete rules",
    snapshot.constraints.filter((row) => row.type === "f").length >= 20,
    snapshot.constraints.filter((row) => row.type === "f").length,
  );
  check(
    "foreign keys record cascade and set-null rules",
    snapshot.constraints.some((row) => /on delete cascade/i.test(row.definition)) &&
      snapshot.constraints.some((row) => /on delete set null/i.test(row.definition)),
  );
  check(
    "composite primary keys are captured",
    snapshot.constraints.some((row) =>
      /primary key \(day, user_id, provider, model, action, plan\)/i.test(row.definition),
    ),
  );
  check(
    "named unique constraints are captured",
    snapshot.constraints.some((row) => /unique \(user_id, request_id\)/i.test(row.definition)),
  );
  check("check constraints are captured", snapshot.constraints.some((row) => /^check \(/i.test(row.definition.trim())));
  check(
    "the active-device partial index is captured",
    snapshot.indexes.some(
      (row) => row.name === "vault_devices_user_active_idx" && /where \(revoked_at is null\)/i.test(row.definition),
    ),
  );
  check(
    "nullable columns are distinguished from not-null columns",
    snapshot.columns.some((row) => row.table === "vault_devices" && row.column === "revoked_at" && !row.notNull) &&
      snapshot.columns.some((row) => row.table === "vault_devices" && row.column === "device_id" && row.notNull),
  );
  check("functions carry a body hash", snapshot.functions.every((row) => /^[a-f0-9]{16}$/.test(row.bodyHash)) && snapshot.functions.length >= 30, snapshot.functions.length);
  check(
    "the append-only audit trigger is captured",
    snapshot.triggers.some(
      (row) => row.name === "admin_audit_log_append_only" && /before (update|delete)/i.test(row.definition),
    ),
  );

  const identical = diffSchema(snapshot, snapshot);
  check("a schema compared with itself reports no differences", identical.ok, identical.areas.filter((row) => !row.ok));

  // Mutate a real catalog so the differ is proven against genuine schema drift.
  const db = new PGlite();
  await db.exec(`create table public.sample (id uuid primary key, label text not null);`);
  const sampleQuery = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    ((await db.query(sql, params as never[])).rows || []) as T[];
  const before = await snapshotPublicSchema(sampleQuery);
  await db.exec(`alter table public.sample drop column label;`);
  const after = await snapshotPublicSchema(sampleQuery);
  const drift = diffSchema(before, after);
  check(
    "a dropped column is reported as missing",
    !drift.ok &&
      drift.areas
        .find((row) => row.area === "Columns, types and nullability")
        ?.differences.some((entry) => /missing: sample\.label text not null/.test(entry)) === true,
    drift.areas.filter((row) => !row.ok),
  );
  await db.close();

  // A missing table, an extra table and a changed body must all surface.
  const synthetic = diffSchema(
    emptySnapshot({
      tables: ["a", "b"],
      constraints: [{ table: "a", type: "f", definition: "FOREIGN KEY (x) REFERENCES b(id) ON DELETE CASCADE" }],
      functions: [{ signature: "f() -> integer", bodyHash: "aaaaaaaaaaaaaaaa" }],
    }),
    emptySnapshot({
      tables: ["a", "c"],
      constraints: [{ table: "a", type: "f", definition: "FOREIGN KEY (x) REFERENCES b(id) ON DELETE RESTRICT" }],
      functions: [{ signature: "f() -> integer", bodyHash: "bbbbbbbbbbbbbbbb" }],
    }),
  );
  check("a missing table is reported", synthetic.areas.find((row) => row.area === "Public tables")?.differences.some((entry) => /missing: b/.test(entry)) === true);
  check("an unexpected table is reported", synthetic.areas.find((row) => row.area === "Public tables")?.differences.some((entry) => /unexpected: c/.test(entry)) === true);
  check("a changed delete rule is reported", synthetic.areas.find((row) => row.area === "Foreign keys and delete rules")?.differences.some((entry) => /unexpected: a foreign key/.test(entry)) === true);
  check("a changed function body is reported", synthetic.areas.find((row) => row.area === "Functions and signatures")?.differences.some((entry) => /body changed: f\(\)/.test(entry)) === true);
  check("the synthetic comparison fails as a whole", synthetic.ok === false);
} catch (error) {
  failed += 1;
  console.error(`FAIL  ${error instanceof Error ? error.stack || error.message : String(error)}`);
}

console.log(`\nSchema inventory test: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exitCode = 1;
