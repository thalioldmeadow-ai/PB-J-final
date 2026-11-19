/**
 * Public-schema audit against a live Supabase database.
 *
 * A clean replay of `supabase/migrations` is the expectation; the hosted
 * catalog is compared against it for columns and types, primary keys, unique and
 * check constraints, foreign keys with their delete rules, indexes, triggers,
 * function signatures and bodies, and sequences.
 *
 * Connection preference:
 *   1. SUPABASE_DB_URL
 *   2. the project's session pooler, built from SUPABASE_URL + SUPABASE_DB_PASSWORD
 *
 * The session is opened read-only, so this cannot change the database. It never
 * prints a credential or a connection string.
 *
 * Run: npm run schema:catalog
 * Disposable target: npm run stage86:schema
 */

import path from "node:path";
import { diffSchema, replaySchema, snapshotPublicSchema, type Query } from "./schema-catalog";

// The Stage 8.6 wrapper loads a validated disposable target first. Loading `.env`
// afterwards would put production values back, so only the direct invocation reads it.
if (!process.env.STAGE86_TEST_PROJECT) {
  try {
    if (typeof process.loadEnvFile === "function") {
      process.loadEnvFile(path.resolve(process.cwd(), ".env"));
    }
  } catch {
    // A host may inject variables directly.
  }
}

const { default: pg } = await import("pg");

const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const DB_URL = (process.env.SUPABASE_DB_URL || process.env.SUPABASE_TEST_DB_URL || "").trim();
const DB_PASSWORD = (process.env.SUPABASE_DB_PASSWORD || "").trim();
const PROJECT_REF = SUPABASE_URL.replace(/^https?:\/\//, "").split(".")[0] || "";

const REGIONS = [
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
  "eu-west-1",
  "eu-west-2",
  "eu-west-3",
  "eu-central-1",
  "ap-southeast-1",
  "ap-southeast-2",
  "ap-northeast-1",
  "ap-northeast-2",
  "ap-south-1",
  "sa-east-1",
  "ca-central-1",
];

const connect = async () => {
  if (DB_URL) {
    const client = new pg.Client({
      connectionString: DB_URL,
      ssl: { rejectUnauthorized: false },
      connectionTimeoutMillis: 8000,
      options: "-c default_transaction_read_only=on",
      application_name: "pbj-schema-catalog",
    });
    await client.connect();
    return { client, via: "SUPABASE_DB_URL" };
  }
  if (!DB_PASSWORD || !PROJECT_REF) return { client: null, via: "", failures: [] as string[] };

  const hosts: string[] = [];
  for (const prefix of ["aws-0", "aws-1"]) {
    for (const region of REGIONS) hosts.push(`${prefix}-${region}.pooler.supabase.com`);
  }

  const failures: string[] = [];
  for (const host of hosts) {
    const client = new pg.Client({
      host,
      port: 5432,
      user: `postgres.${PROJECT_REF}`,
      password: DB_PASSWORD,
      database: "postgres",
      ssl: { rejectUnauthorized: false },
      connectionTimeoutMillis: 4000,
      options: "-c default_transaction_read_only=on",
      application_name: "pbj-schema-catalog",
    });
    try {
      await client.connect();
      return { client, via: `session pooler ${host}`, failures };
    } catch (error) {
      failures.push(`${host}: ${String((error as Error).message || "").split("\n")[0].slice(0, 80)}`);
      await client.end().catch(() => undefined);
    }
  }
  return { client: null, via: "", failures };
};

console.log("Public-schema audit");
console.log("===================");
console.log(`Project: ${PROJECT_REF || "not configured"}`);
console.log(
  `Database: ${DB_URL ? "SUPABASE_DB_URL present" : DB_PASSWORD ? "absent (using session pooler with the configured DB password)" : "absent"}`,
);

const replay = await replaySchema();
console.log(`Replay: ${replay.files.length} migration(s) applied to an empty embedded schema.`);
console.log("");

const connection = await connect();
if (!connection.client) {
  console.log("BLOCKED: no read-only database session could be established.");
  if (connection.failures?.length) {
    console.log("First failures (hosts only, no credentials):");
    for (const failure of connection.failures.slice(0, 4)) console.log(`  ${failure}`);
  }
  console.log("");
  console.log("Add SUPABASE_DB_URL (or SUPABASE_DB_PASSWORD) for this project, then re-run:");
  console.log("  npm run schema:catalog");
  process.exit(3);
}

const db = connection.client;
const query: Query = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  (await db.query(sql, params as never[])).rows as T[];

try {
  await db.query("begin transaction read only");
  const readOnly = (await query<{ transaction_read_only: string }>("show transaction_read_only"))[0]
    ?.transaction_read_only;
  if (String(readOnly) !== "on") {
    throw new Error(`refusing to audit: transaction_read_only=${readOnly}`);
  }
  console.log(`Connected read-only via ${connection.via}.`);
  console.log("");

  const hosted = await snapshotPublicSchema(query);
  const comparison = diffSchema(replay.snapshot, hosted);

  console.log("| Area | Replay | Hosted | Result |");
  console.log("|---|---|---|---|");
  for (const entry of comparison.areas) {
    console.log(`| ${entry.area} | ${entry.expected} | ${entry.actual} | ${entry.ok ? "PASS" : "FAIL"} |`);
  }

  const failures = comparison.areas.filter((entry) => !entry.ok);
  if (failures.length > 0) {
    console.log("");
    console.log("Differences (hosted catalog versus a clean replay of supabase/migrations):");
    for (const entry of failures) {
      console.log("");
      console.log(`${entry.area}:`);
      for (const difference of entry.differences) console.log(`  ${difference}`);
    }
  }

  const counts = {
    tables: hosted.tables.length,
    columns: hosted.columns.length,
    constraints: hosted.constraints.length,
    foreignKeys: hosted.constraints.filter((row) => row.type === "f").length,
    indexes: hosted.indexes.length,
    triggers: hosted.triggers.length,
    functions: hosted.functions.length,
  };

  console.log("");
  if (comparison.ok) {
    console.log(
      `PASS: the hosted public schema matches a clean replay of the migration chain — ${counts.tables} tables, ${counts.columns} columns, ${counts.constraints} constraints (${counts.foreignKeys} foreign keys), ${counts.indexes} indexes, ${counts.triggers} triggers, ${counts.functions} functions.`,
    );
  } else {
    console.log(
      `FAIL: ${failures.length} area(s) differ from the replay — ${counts.tables} tables, ${counts.columns} columns, ${counts.constraints} constraints (${counts.foreignKeys} foreign keys), ${counts.indexes} indexes, ${counts.triggers} triggers, ${counts.functions} functions.`,
    );
    process.exitCode = 1;
  }
} finally {
  await db.query("rollback").catch(() => undefined);
  await db.end().catch(() => undefined);
}
