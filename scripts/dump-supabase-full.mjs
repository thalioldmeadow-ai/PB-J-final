#!/usr/bin/env node
/**
 * Read-only logical export of the hosted Supabase database using the pg driver.
 *
 * Usage:
 *   PBJ_DUMP_DIR=/secure/empty/dir SUPABASE_DB_PASSWORD=... node scripts/dump-supabase-full.mjs
 *
 * Connects over the IPv4 session pooler, writes one JSON array per base table plus a
 * manifest of row counts and SHA-256 digests. Prints counts only; never prints rows,
 * the password or auth column values.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Client } from "pg";

const readEnvKey = (file, key) => {
  if (!fs.existsSync(file)) return "";
  const line = fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .find((entry) => entry.startsWith(`${key}=`));
  if (!line) return "";
  return line
    .slice(key.length + 1)
    .trim()
    .replace(/^"(.*)"$/, "$1")
    .replace(/^'(.*)'$/, "$1");
};

const password = process.env.SUPABASE_DB_PASSWORD || readEnvKey(".env", "SUPABASE_DB_PASSWORD");
if (!password) {
  console.error("No SUPABASE_DB_PASSWORD in the environment or .env");
  process.exit(2);
}

const outDir = process.env.PBJ_DUMP_DIR;
if (!outDir) {
  console.error("Set PBJ_DUMP_DIR to an empty directory outside the project");
  process.exit(2);
}
fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });

const client = new Client({
  host: process.env.PBJ_DB_HOST || "aws-0-eu-west-1.pooler.supabase.com",
  port: Number(process.env.PBJ_DB_PORT || 5432),
  user: process.env.PBJ_DB_USER || "postgres.hiigecnrtnvhtfkkoqln",
  password,
  database: process.env.PBJ_DB_NAME || "postgres",
  ssl: { rejectUnauthorized: false },
  connectionTimeoutMillis: 20_000,
});

const digest = (value) => crypto.createHash("sha256").update(value).digest("hex");
const manifest = {
  createdAt: new Date().toISOString(),
  method: "read-only row_to_json export over the session pooler",
  host: process.env.PBJ_DB_HOST || "aws-0-eu-west-1.pooler.supabase.com",
  database: process.env.PBJ_DB_NAME || "postgres",
  server: null,
  tables: {},
};

const exportTable = async (schema, table) => {
  const ident = `"${schema}"."${table}"`;
  const { rows } = await client.query(
    `SELECT row_to_json(t)::text AS row FROM (SELECT * FROM ${ident}) t`,
  );
  const lines = rows.map((entry) => entry.row);
  const payload = `[\n${lines.join(",\n")}\n]\n`;
  const file = `${schema}.${table}.json`;
  fs.writeFileSync(path.join(outDir, file), payload, { mode: 0o600 });
  manifest.tables[`${schema}.${table}`] = {
    rows: lines.length,
    bytes: Buffer.byteLength(payload),
    sha256: digest(payload),
  };
  return lines.length;
};

try {
  await client.connect();
  await client.query("set statement_timeout = '180s'");
  await client.query("set default_transaction_read_only = on");
  manifest.server = (await client.query("select version()")).rows[0].version;

  const publicTables = (
    await client.query(
      "select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name",
    )
  ).rows.map((entry) => entry.table_name);
  for (const table of publicTables) await exportTable("public", table);

  for (const table of ["users", "identities", "mfa_factors"]) {
    const found = await client.query(
      "select 1 from information_schema.tables where table_schema = 'auth' and table_name = $1",
      [table],
    );
    if (found.rowCount) await exportTable("auth", table);
  }

  const catalog = await client.query(`
    select
      (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public')::int as functions,
      (select count(*) from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and not t.tgisinternal)::int as triggers,
      (select count(*) from pg_policies where schemaname = 'public')::int as policies
  `);
  manifest.catalog = catalog.rows[0];
  fs.writeFileSync(path.join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
  });

  const rows = Object.values(manifest.tables).reduce((total, entry) => total + entry.rows, 0);
  console.log(`SERVER=${manifest.server.split(" ").slice(0, 2).join(" ")}`);
  console.log(`TABLES=${Object.keys(manifest.tables).length}`);
  console.log(`ROWS=${rows}`);
  console.log(`CATALOG=${JSON.stringify(manifest.catalog)}`);
  console.log(`OUT=${outDir}`);
} catch (error) {
  console.error(`DUMP_FAIL ${error.code || ""} ${String(error.message).split(password).join("***")}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
