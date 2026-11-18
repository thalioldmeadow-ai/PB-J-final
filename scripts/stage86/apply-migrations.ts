/**
 * Stage 8.6 hosted migration runner.
 *
 * Two modes, both require the disposable-target guard and the exact
 * `STAGE86_CONFIRM_TARGET` confirmation:
 *
 *   npx tsx scripts/stage86/apply-migrations.ts            # plan, read-only
 *   npx tsx scripts/stage86/apply-migrations.ts --apply    # write, one file per transaction
 *
 * Why this exists: `psql` is not installed for this project, `supabase db push`
 * applies several files in one run and rewrites history in ways that are hard to
 * audit, and a bare `psql -f` loop checks nothing. This runner:
 *
 *   1. validates the disposable target through the same guard as `stage86:check`
 *      and refuses the known production ref;
 *   2. re-reads the connected database identity before *every* file and aborts
 *      if it changed;
 *   3. applies each file in its own transaction with stop-on-first-error;
 *   4. records each committed version through the Supabase CLI's own
 *      `migration repair` (never a hand-written history row), so the CLI's schema
 *      and columns are created by the CLI itself;
 *   5. verifies the group after every group of files;
 *   6. skips versions already present in the history, so a rerun resumes instead
 *      of duplicating.
 *
 * It never prints a credential or a connection string.
 */

import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import pg from "pg";
import { runChain, type MigrationFile } from "./migrate-core";
import { verifyGroup } from "./verify-groups";
import { loadStage86Target, requireTargetConfirmation } from "./target";

const run = promisify(execFile);

const MIGRATION_DIR = path.join(process.cwd(), "supabase", "migrations");
const APPLY = process.argv.includes("--apply");

const target = loadStage86Target();
requireTargetConfirmation(target);

const connectionString = (process.env.SUPABASE_DB_URL || "").trim();
if (!connectionString) throw new Error("SUPABASE_DB_URL is required (direct host or project session pooler)");

const client = new pg.Client({
  connectionString,
  ssl: { rejectUnauthorized: false },
  connectionTimeoutMillis: 15000,
  application_name: "pbj-stage86-migrate",
});

const query = async <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) =>
  (await client.query<T>(sql, params as never[])).rows;

const files: MigrationFile[] = fs
  .readdirSync(MIGRATION_DIR)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((file) => {
    const version = file.slice(0, 14);
    const name = file.slice(15).replace(/\.sql$/, "");
    return {
      version,
      name,
      file,
      sql: fs.readFileSync(path.join(MIGRATION_DIR, file), "utf8"),
    };
  });

interface Identity {
  user: string;
  database: string;
  version: string;
  address: string;
  port: number;
}

const readIdentity = async (): Promise<Identity> => {
  const row = (
    await query<{
      db_user: string;
      database: string;
      server_version: string;
      address: string | null;
      port: number | null;
    }>(`
      select current_user as db_user,
             current_database() as database,
             current_setting('server_version') as server_version,
             host(inet_server_addr()) as address,
             inet_server_port() as port
    `)
  )[0];
  return {
    user: row.db_user,
    database: row.database,
    version: row.server_version,
    address: row.address || "unix-socket",
    port: row.port || 0,
  };
};

const fingerprint = (identity: Identity) =>
  `${identity.user}@${identity.address}:${identity.port}/${identity.database} (pg ${identity.version})`;

const assertIdentity = (identity: Identity) => {
  if (identity.database !== "postgres") {
    throw new Error(`refusing: connected database is "${identity.database}", expected "postgres"`);
  }
  // Pooler connections authenticate as `postgres.<ref>`; the direct host uses
  // plain `postgres`. Anything else is ambiguous and refused.
  const expected = [`postgres.${target.projectRef}`, "postgres"];
  if (!expected.includes(identity.user)) {
    throw new Error(
      `refusing: connected role "${identity.user}" does not belong to project ${target.projectRef}`,
    );
  }
};

const readHistory = async (): Promise<{ exists: boolean; versions: string[]; columns: string[] }> => {
  const table = await query<{ exists: string | null }>(
    "select to_regclass('supabase_migrations.schema_migrations')::text as exists",
  );
  if (!table[0]?.exists) return { exists: false, versions: [], columns: [] };
  const columns = (
    await query<{ column_name: string }>(`
      select column_name from information_schema.columns
       where table_schema = 'supabase_migrations' and table_name = 'schema_migrations'
       order by ordinal_position
    `)
  ).map((row) => row.column_name);
  const versions = (
    await query<{ version: string }>(
      "select version::text from supabase_migrations.schema_migrations order by version",
    )
  ).map((row) => row.version);
  return { exists: true, versions, columns };
};

const publicTableCount = async (): Promise<number> =>
  (
    await query<{ count: number }>(`
      select count(*)::int as count from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind in ('r', 'p')
    `)
  )[0].count;

const roleExists = async (role: string): Promise<boolean> =>
  (await query<{ ok: boolean }>("select exists (select 1 from pg_roles where rolname = $1) as ok", [role]))[0].ok;

// --------------------------------------------------------------------- record

const recordVersion = async (migration: MigrationFile) => {
  // Never write history by hand: the CLI creates its own schema/table with its
  // own columns and backfills name/statements from the local file.
  const env = { ...process.env };
  delete env.SUPABASE_ACCESS_TOKEN;
  delete env.SUPABASE_DB_PASSWORD;
  await run(
    "npx",
    ["supabase", "migration", "repair", "--status", "applied", migration.version, `--remote=${connectionString}`, "--yes"],
    { env, timeout: 120000 },
  );
};

// ----------------------------------------------------------------------- main

const main = async () => {
  await client.connect();
  const identity = await readIdentity();
  assertIdentity(identity);
  const identityFingerprint = fingerprint(identity);

  console.log(`Connected: ${identityFingerprint}`);
  console.log(`Mode: ${APPLY ? "APPLY (writes)" : "PLAN (read-only)"}`);

  if (!APPLY) {
    await client.query("begin transaction read only");
    try {
      const history = await readHistory();
      const tables = await publicTableCount();
      console.log(`History table: ${history.exists ? `present (${history.versions.length} rows)` : "absent"}`);
      if (history.exists) console.log(`Recorded: ${history.versions.join(", ") || "(none)"}`);
      console.log(`Public tables: ${tables}`);
      if (tables > 0) {
        const names = (
          await query<{ relname: string }>(`
            select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
             where n.nspname = 'public' and c.relkind in ('r','p','v','m')
             order by c.relname
          `)
        ).map((row) => row.relname);
        console.log(`  ${names.join(", ")}`);
      }
      const functions = (
        await query<{ count: number }>(`
          select count(*)::int as count from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public'
        `)
      )[0].count;
      const policies = (
        await query<{ count: number }>("select count(*)::int as count from pg_policies where schemaname = 'public'")
      )[0].count;
      console.log(`Public functions: ${functions}; public policies: ${policies}`);
      console.log(`auth.uid(): ${(await query<{ ok: string | null }>("select to_regprocedure('auth.uid()')::text as ok"))[0]?.ok ? "present" : "MISSING"}`);
      const pending = files.filter((file) => !history.versions.includes(file.version));
      console.log(`Pending: ${pending.length}`);
      for (const file of pending) console.log(`  ${file.version}  ${file.name}`);
      for (const role of ["anon", "authenticated", "service_role"]) {
        console.log(`Role ${role}: ${(await roleExists(role)) ? "present" : "MISSING"}`);
      }
    } finally {
      await client.query("rollback").catch(() => undefined);
    }
    return;
  }

  // Writes start here.
  const history = await readHistory();
  const tables = await publicTableCount();
  const unknown = history.versions.filter((version) => !files.some((file) => file.version === version));
  if (unknown.length > 0) {
    throw new Error(
      `refusing: the history contains versions that are not local files (${unknown.join(", ")}); inspect before writing`,
    );
  }
  if (!history.exists && tables > 0) {
    throw new Error(
      `refusing: public has ${tables} tables but no migration history; this is an ambiguous state. ` +
        "Record the applied versions only after inspecting the catalog.",
    );
  }
  for (const role of ["anon", "authenticated", "service_role"]) {
    if (!(await roleExists(role))) throw new Error(`refusing: role ${role} is missing (not a Supabase project?)`);
  }
  const authUid = await query<{ ok: string | null }>("select to_regprocedure('auth.uid()')::text as ok");
  if (!authUid[0]?.ok) throw new Error("refusing: auth.uid() is missing (not a Supabase project?)");

  const result = await runChain(files, new Set(history.versions), {
    log: (message) => console.log(`  ${message}`),
    beforeEach: async () => {
      // Re-read identity before every file: a pooler or failover switch must stop
      // the run rather than apply the next file to a different database.
      const current = fingerprint(await readIdentity());
      if (current !== identityFingerprint) {
        throw new Error(`connection identity changed: was ${identityFingerprint}, now ${current}`);
      }
    },
    apply: async (migration) => {
      await client.query("begin");
      try {
        await client.query(migration.sql);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback").catch(() => undefined);
        throw error;
      }
    },
    record: async (migration) => {
      await recordVersion(migration);
      console.log(`  recorded ${migration.version} in supabase_migrations.schema_migrations`);
    },
    verify: async (group) => {
      const checks = await verifyGroup(query, group);
      for (const entry of checks) {
        console.log(`  ${entry.ok ? "ok  " : "FAIL"} ${entry.name}${entry.detail ? ` (${entry.detail})` : ""}`);
      }
      return checks;
    },
  });

  const after = await readHistory();
  console.log(
    `\nApplied ${result.applied.length}, skipped ${result.skipped.length}. History rows: ${after.versions.length}.`,
  );
  console.log(
    "Next (read-only) proof that the CLI will not reapply anything:\n" +
      "  npx supabase migration list --remote=\"$SUPABASE_DB_URL\"\n" +
      "  npx supabase db push --dry-run --remote=\"$SUPABASE_DB_URL\"",
  );
};

main()
  .catch((error) => {
    console.error(`Stage 8.6 migration run failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await client.end().catch(() => undefined);
  });
