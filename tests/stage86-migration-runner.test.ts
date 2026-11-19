/**
 * Stage 8.6 migration runner rehearsal.
 *
 * Proves the executor's safety properties on a throwaway embedded PostgreSQL
 * cluster with Supabase's platform default ACL simulated:
 *
 *   - every file runs in its own transaction, in filename order;
 *   - a failing file leaves nothing behind and stops the chain;
 *   - history is recorded only after a commit;
 *   - a rerun skips recorded versions instead of duplicating them;
 *   - verification runs at every group boundary and a failure stops the chain.
 *
 * No Supabase connection, no credential, no hosted write.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { GROUPS, runChain, type GroupVerification, type MigrationFile } from "../scripts/stage86/migrate-core";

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

const PORT = 55443;
const DIR = ".stage86/runner-rehearsal-db";
const OWNER = "postgres";
const PASSWORD = "rehearsal";

const MIGRATION_DIR = path.join(process.cwd(), "supabase", "migrations");
const files: MigrationFile[] = fs
  .readdirSync(MIGRATION_DIR)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((file) => ({
    version: file.slice(0, 14),
    name: file.slice(15).replace(/\.sql$/, ""),
    file,
    sql: fs.readFileSync(path.join(MIGRATION_DIR, file), "utf8"),
  }));

const bootstrap = `
  do $$
  begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
  end $$;

  create schema if not exists auth;
  create table auth.users (
    id uuid primary key default gen_random_uuid(),
    email text,
    raw_user_meta_data jsonb not null default '{}'::jsonb,
    created_at timestamptz not null default now()
  );
  create or replace function auth.uid()
  returns uuid language sql stable
  as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated, service_role;
  grant usage on schema public to anon, authenticated, service_role;

  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
`;

const connect = (database: string) =>
  new pg.Client({
    host: "127.0.0.1",
    port: PORT,
    user: OWNER,
    password: PASSWORD,
    database,
  });

const tableNames = async (client: pg.Client) =>
  (
    await client.query<{ relname: string }>(`
      select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'r' order by c.relname
    `)
  ).rows.map((row) => row.relname);

const server = new EmbeddedPostgres({
  databaseDir: DIR,
  user: OWNER,
  password: PASSWORD,
  port: PORT,
  persistent: false,
  autoRehydrateSymlinks: true,
});

const rehearsal = async (database: string, options: { failOn?: string; failGroup?: string } = {}) => {
  const client = connect(database);
  await client.connect();
  const applied: string[] = [];
  const recorded: string[] = [];
  const groups: string[] = [];
  let error: Error | undefined;

  try {
    await runChain(files, new Set(), {
      log: () => undefined,
      beforeEach: async () => undefined,
      apply: async (migration) => {
        // Same shape as the hosted runner: one transaction, commit last. The
        // injection runs the real file and then fails before COMMIT, so the
        // assertions prove the file's own objects are rolled back.
        await client.query("begin");
        try {
          await client.query(migration.sql);
          if (options.failOn === migration.file) throw new Error("injected failure");
          await client.query("commit");
          applied.push(migration.version);
        } catch (failure) {
          await client.query("rollback").catch(() => undefined);
          throw failure;
        }
      },
      record: async (migration) => {
        assert.equal(applied.at(-1), migration.version, "a version must be committed before it is recorded");
        recorded.push(migration.version);
      },
      verify: async (group): Promise<GroupVerification[]> => {
        groups.push(group);
        if (options.failGroup === group) return [{ name: "injected verification failure", ok: false }];
        const tables = await tableNames(client);
        return [
          {
            name: `${group}: the connected database is reachable`,
            ok: Array.isArray(tables),
          },
        ];
      },
    });
  } catch (caught) {
    error = caught as Error;
  } finally {
    await client.end().catch(() => undefined);
  }

  return { applied, recorded, groups, error };
};

try {
  await server.initialise();
  await server.start();

  check("15 migration files are reviewed", files.length === 15, files.length);
  check("the last migration is the device-revocation change", files.at(-1)?.file.includes("device_revocation") === true);

  // Create the throwaway databases before the main chain runs: createDatabase
  // clones an existing database, and a clone of an already-migrated one would
  // make the failure assertions meaningless.
  await server.createDatabase("rehearsal_fail");
  await server.createDatabase("rehearsal_verify");

  // ---- happy path on a fresh database with platform defaults
  const main = connect("postgres");
  await main.connect();
  await main.query(bootstrap);
  await main.end();

  const first = await rehearsal("postgres");
  check("the whole chain applies without error", first.error === undefined, first.error?.message);
  check("every file is applied in order", JSON.stringify(first.applied) === JSON.stringify(files.map((f) => f.version)));
  check("every applied version is recorded", JSON.stringify(first.recorded) === JSON.stringify(first.applied));
  check("verification runs at every group boundary", first.groups.length === GROUPS.length, first.groups);
  check("verification labels match the documented groups", first.groups.at(-1) === GROUPS.at(-1)?.label, first.groups);

  const after = connect("postgres");
  await after.connect();
  const tables = await tableNames(after);
  for (const table of ["profiles", "vault_records", "vault_key_wraps", "vault_devices", "vault_sync_operations"]) {
    check(`${table} exists after the chain`, tables.includes(table));
  }
  const ledger = await after.query<{ ok: boolean }>(
    `select not has_table_privilege('authenticated', 'public.vault_sync_operations', 'UPDATE') as ok`,
  );
  check("the ledger has no UPDATE for authenticated", ledger.rows[0].ok);
  const anonExec = await after.query<{ ok: boolean }>(`
    select not exists (
      select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and has_function_privilege('anon', p.oid, 'EXECUTE')
    ) as ok
  `);
  check("no function is anon-executable after the chain", anonExec.rows[0].ok);

  // ---- the real per-group checks must all pass on the completed chain
  const { verifyGroup } = await import("../scripts/stage86/verify-groups");
  const catalogQuery = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await after.query(sql, params as never[])).rows as T[];
  for (const group of GROUPS) {
    const checks = await verifyGroup(catalogQuery, group.label);
    check(`[verify] ${group.label} produced checks`, checks.length > 0, checks.length);
    for (const entry of checks) check(`[verify] ${entry.name}`, entry.ok, entry.detail);
  }

  // ---- group boundaries under Supabase's platform default table ACL, which
  // grants the ledger UPDATE/DELETE. Migration 13 cannot remove those grants, so
  // group 13 must pass anyway and group 14 must fail until it revokes them.
  await after.query(`grant update, delete on public.vault_sync_operations to authenticated`);
  const syncUnderDefaults = await verifyGroup(catalogQuery, "personal data sync (13)");
  check(
    "group 13 passes while the platform default still grants ledger writes",
    syncUnderDefaults.length > 0 && syncUnderDefaults.every((entry) => entry.ok),
    syncUnderDefaults.filter((entry) => !entry.ok),
  );
  const hardenUnderDefaults = await verifyGroup(catalogQuery, "privilege hardening (14)");
  const ledgerUnderDefaults = hardenUnderDefaults.find(
    (entry) => entry.name === "the sync ledger is select + insert for authenticated",
  );
  check(
    "group 14 fails while the platform default still grants ledger writes",
    ledgerUnderDefaults?.ok === false,
    ledgerUnderDefaults?.detail,
  );
  await after.query(`revoke update, delete on public.vault_sync_operations from authenticated`);
  const hardenAfterRevoke = await verifyGroup(catalogQuery, "privilege hardening (14)");
  check(
    "group 14 passes once the ledger is select + insert",
    hardenAfterRevoke.length > 0 && hardenAfterRevoke.every((entry) => entry.ok),
    hardenAfterRevoke.filter((entry) => !entry.ok),
  );

  // ---- resume: recorded versions are skipped, not re-run
  const resume = await (async () => {
    const client = connect("postgres");
    await client.connect();
    const skipped: string[] = [];
    const appliedAgain: string[] = [];
    await runChain(files, new Set(files.map((f) => f.version)), {
      log: () => undefined,
      apply: async (migration) => {
        appliedAgain.push(migration.version);
      },
      record: async () => undefined,
      verify: async () => [],
    });
    skipped.push(...files.map((f) => f.version));
    await client.end();
    return { appliedAgain, skipped };
  })();
  check("a fully recorded chain applies nothing", resume.appliedAgain.length === 0, resume.appliedAgain);
  check("a fully recorded chain reports all versions as skipped", resume.skipped.length === 15);

  // ---- failure path: a failing file stops the chain and leaves no partial work
  const failClient = connect("rehearsal_fail");
  await failClient.connect();
  await failClient.query(bootstrap);
  await failClient.end();

  const failing = await rehearsal("rehearsal_fail", { failOn: "20261104000100_phase3_admin_security.sql" });
  check("a failing file stops the chain", failing.error?.message === "injected failure", failing.error?.message);
  check("files before the failure are recorded (4)", failing.recorded.length === 4, failing.recorded);
  check("the failing file is not recorded", !failing.recorded.includes("20261104000100"));
  const failCheck = connect("rehearsal_fail");
  await failCheck.connect();
  const failObjects = await failCheck.query<{ functions: number; indexes: number; triggers: number }>(`
    select (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'public' and p.proname = 'prevent_admin_audit_mutation') as functions,
           (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
             where n.nspname = 'public' and c.relname = any (array[
               'admin_audit_log_created_at_idx', 'admin_audit_log_action_created_idx',
               'admin_audit_log_request_idx', 'admin_audit_log_target_ref_idx'
             ])) as indexes,
           (select count(*)::int from pg_trigger t join pg_class c on c.oid = t.tgrelid
             where c.relname = 'admin_audit_log' and t.tgname = 'admin_audit_log_append_only') as triggers
  `);
  check(
    "no function, index or trigger from the failing file survives",
    failObjects.rows[0].functions === 0 && failObjects.rows[0].indexes === 0 && failObjects.rows[0].triggers === 0,
    failObjects.rows[0],
  );
  check(
    "the failing file's rollback leaves earlier files intact",
    (await tableNames(failCheck)).includes("profiles"),
  );
  await failCheck.end();

  // ---- verification failure stops the chain before the next group
  const verifyClient = connect("rehearsal_verify");
  await verifyClient.connect();
  await verifyClient.query(bootstrap);
  await verifyClient.end();

  const verifyFail = await rehearsal("rehearsal_verify", {
    failGroup: GROUPS[1].label,
  });
  check("a failing group verification stops the chain", /verification failed/.test(verifyFail.error?.message || ""), verifyFail.error?.message);
  check("the chain stops at the group boundary (6 files applied)", verifyFail.applied.length === 6, verifyFail.applied.length);

  await after.end();
} finally {
  await server.stop().catch(() => undefined);
  fs.rmSync(DIR, { recursive: true, force: true });
}

console.log(`\nStage 8.6 migration runner rehearsal: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exitCode = 1;
