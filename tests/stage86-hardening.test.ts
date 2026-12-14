/**
 * Stage 8.6 privilege-hardening review (migration 14).
 *
 * Replays the full 14-migration chain on an embedded PostgreSQL-compatible
 * engine with Supabase's platform default ACLs simulated first. A plain PGlite
 * cluster grants no default table/function privileges to `anon` or
 * `authenticated`, which is exactly why earlier replays could not see the
 * findings this suite covers.
 *
 * No Supabase connection, no credentials, no real data.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";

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

const db = new PGlite();
const exec = (sql: string) => db.exec(sql);
const rows = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> =>
  (await db.query(sql, params)).rows as T[];
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T> =>
  (await rows<T>(sql, params))[0];

const MIGRATION_DIR = path.join(process.cwd(), "supabase", "migrations");
const ROLLBACK_DIR = path.join(process.cwd(), "supabase", "rollback");
const HARDENING = "20261118000100_harden_privilege_defaults.sql";

/** Run a statement as a role and report whether PostgreSQL refused it. */
const deniedFor = async (role: string, sql: string): Promise<boolean> => {
  await exec(`set role ${role};`);
  try {
    await exec(sql);
    return false;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // RLS violations report SQLSTATE 42501 without saying "permission denied".
    const code = (error as { code?: string } | null)?.code;
    return /permission denied|42501/i.test(message) || code === "42501";
  } finally {
    await exec("reset role;");
  }
};

const allowedFor = async (role: string, sql: string): Promise<boolean> => {
  await exec(`set role ${role};`);
  try {
    await exec(sql);
    return true;
  } catch {
    return false;
  } finally {
    await exec("reset role;");
  }
};

const hasPrivilege = async (sql: string): Promise<boolean> => {
  const row = await one<{ ok: boolean }>(sql);
  return row.ok === true;
};

// Supabase's platform default ACL, reproduced as the migration owner would see
// it: every object created in schema public is granted to the three API roles.
const platformDefaults = `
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

try {
  await exec(platformDefaults);

  const migrations = fs.readdirSync(MIGRATION_DIR).filter((name) => name.endsWith(".sql")).sort();
  check("16 migrations are present", migrations.length === 16, migrations);
  check("the privilege-hardening migration is present", migrations.includes(HARDENING), HARDENING);
  check(
    "only reviewed migrations follow the privilege hardening",
    // Device revocation is metadata only; account recovery adds two
    // server-only tables and two service-role functions with explicit revokes.
    migrations
      .slice(migrations.indexOf(HARDENING) + 1)
      .every((name) => name.includes("device_revocation") || name.includes("account_recovery")),
    migrations.slice(migrations.indexOf(HARDENING) + 1),
  );

  // Prove the simulation is faithful before trusting it: the first migration
  // must already hand `authenticated` EXECUTE on a SECURITY DEFINER function
  // through the default ACL, which is the Stage 8.6 finding.
  await exec(fs.readFileSync(path.join(MIGRATION_DIR, migrations[0]), "utf8"));
  await exec(fs.readFileSync(path.join(MIGRATION_DIR, migrations[1]), "utf8"));
  await exec(fs.readFileSync(path.join(MIGRATION_DIR, migrations[2]), "utf8"));
  const simulatedLeak = await hasPrivilege(
    "select has_function_privilege('authenticated', 'public.is_admin_for(uuid)'::regprocedure, 'EXECUTE') as ok",
  );
  check("the simulated platform ACL exposes functions before hardening", simulatedLeak === true);

  for (const migration of migrations.slice(3, migrations.indexOf(HARDENING))) {
    await exec(fs.readFileSync(path.join(MIGRATION_DIR, migration), "utf8"));
  }
  // A sequence that existed before the hardening migration, as the platform
  // default ACL would have left it: full access for both API roles.
  await exec(`
    create sequence public.stage86_legacy_seq;
    grant all on sequence public.stage86_legacy_seq to anon, authenticated;
  `);
  const legacySeqExposed = await hasPrivilege(`
    select has_sequence_privilege('authenticated', 'public.stage86_legacy_seq', 'USAGE')
       and has_sequence_privilege('anon', 'public.stage86_legacy_seq', 'UPDATE') as ok
  `);
  check("the simulated platform ACL exposes existing sequences before hardening", legacySeqExposed === true);

  for (const migration of migrations.slice(migrations.indexOf(HARDENING))) {
    await exec(fs.readFileSync(path.join(MIGRATION_DIR, migration), "utf8"));
  }
  check("all 16 migrations apply to a fresh schema with Supabase defaults", true);

  // ----------------------------------------------------- function matrix
  const functions = await rows<{
    signature: string;
    name: string;
    anon: boolean;
    authenticated: boolean;
    service_role: boolean;
    public_grant: boolean;
  }>(`
    select p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as signature,
           p.proname as name,
           has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
           has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated,
           has_function_privilege('service_role', p.oid, 'EXECUTE') as service_role,
           exists (
             select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
              where a.grantee = 0 and a.privilege_type = 'EXECUTE'
           ) as public_grant
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
     order by signature
  `);

  console.log("");
  console.log("| Function | anon | authenticated | service_role | PUBLIC |");
  console.log("|---|---|---|---|---|");
  for (const fn of functions) {
    console.log(
      `| ${fn.signature} | ${fn.anon} | ${fn.authenticated} | ${fn.service_role} | ${fn.public_grant} |`,
    );
  }
  console.log("");

  check("the function matrix is non-trivial", functions.length >= 30, functions.length);
  const anonExecutable = functions.filter((fn) => fn.anon).map((fn) => fn.signature);
  check("no function is executable by anon", anonExecutable.length === 0, anonExecutable);
  const authExecutable = functions.filter((fn) => fn.authenticated).map((fn) => fn.name);
  check(
    "authenticated can execute exactly is_admin()",
    JSON.stringify(authExecutable) === JSON.stringify(["is_admin"]),
    authExecutable,
  );
  const publicExecutable = functions.filter((fn) => fn.public_grant).map((fn) => fn.signature);
  check("no function carries a PUBLIC EXECUTE grant", publicExecutable.length === 0, publicExecutable);
  const serviceMissing = functions.filter((fn) => !fn.service_role).map((fn) => fn.signature);
  check("service_role can execute every public function", serviceMissing.length === 0, serviceMissing);

  // ------------------------------------------------- privilege escalation
  const escalation = [
    "select * from public.reserve_credits(gen_random_uuid(), 'stage86-esc-1', 'ai')",
    "select * from public.settle_credits(gen_random_uuid(), 'stage86-esc-1')",
    "select * from public.refund_credits(gen_random_uuid(), 'stage86-esc-1')",
    "select * from public.import_legacy_wallet('stage86', gen_random_uuid(), 1000, 1000, 'plus', 'x')",
    "select * from public.apply_revenuecat_event('e1', 'INITIAL_PURCHASE', 'c1', array['u1'], 'plus', 'active')",
    "select * from public.admin_adjust_credits(gen_random_uuid(), gen_random_uuid(), 100, 'test', 'test')",
    "select * from public.admin_credit_settings_update(gen_random_uuid(), 'admin', 'a', '{}'::jsonb, '{}'::jsonb)",
    "select * from public.record_admin_audit(gen_random_uuid(), 'admin', 'a', 'credits.adjust')",
    "select * from public.is_admin_for(gen_random_uuid())",
    "select * from public.admin_financial_overview()",
    "select * from public.admin_supabase_overview()",
    "select * from public.replace_recovery_codes(gen_random_uuid(), array[]::text[])",
    "select * from public.consume_recovery_code('a@example.test', repeat('a', 64))",
    "select * from public.auth_recovery_codes",
    "select * from public.auth_apple_tokens",
  ];
  for (const statement of escalation) {
    const fnName = /public\.(\w+)/.exec(statement)?.[1] || statement;
    check(`authenticated is refused ${fnName}`, await deniedFor("authenticated", statement));
    check(`anon is refused ${fnName}`, await deniedFor("anon", statement));
  }

  check(
    "authenticated can still read its own administrator flag",
    await allowedFor("authenticated", "select public.is_admin()"),
  );

  // ---------------------------------------------------------- table matrix
  const grants = await rows<{ table_name: string; grantee: string; privileges: string }>(`
    select table_name, grantee, string_agg(privilege_type, ',' order by privilege_type) as privileges
      from information_schema.role_table_grants
     where table_schema = 'public' and grantee in ('anon', 'authenticated', 'service_role')
     group by table_name, grantee
     order by table_name, grantee
  `);

  const tables = await rows<{ relname: string }>(
    "select relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r','p') order by relname",
  );

  // Signed-in users keep the platform's default read grant on every table;
  // RLS is the row gate. Writes exist only where a migration granted them.
  const writeExtras: Record<string, string> = {
    vault_devices: "DELETE,INSERT,UPDATE",
    vault_key_wraps: "DELETE,INSERT,UPDATE",
    vault_records: "DELETE,INSERT,UPDATE",
    vault_sync_operations: "INSERT",
  };
  // Two server-only tables were stripped of every API-role grant in migration 6.
  // Migration 16's recovery-code and Apple-token tables are server-only too.
  const noGrantTables = new Set([
    "ai_spend_rejections",
    "legacy_credit_imports",
    "auth_recovery_codes",
    "auth_apple_tokens",
  ]);
  const expectedAuthenticated = Object.fromEntries(
    tables
      .filter((table) => !noGrantTables.has(table.relname))
      .map((table) => {
        const extra = writeExtras[table.relname];
        if (!extra) return [table.relname, "SELECT"];
        const privileges = [...new Set(["SELECT", ...extra.split(",")])].sort().join(",");
        return [table.relname, privileges];
      }),
  );

  const authenticatedGrants = Object.fromEntries(
    grants.filter((row) => row.grantee === "authenticated").map((row) => [row.table_name, row.privileges]),
  );
  check(
    "authenticated holds exactly the designed table privileges",
    JSON.stringify(authenticatedGrants) === JSON.stringify(expectedAuthenticated),
    { actual: authenticatedGrants, expected: expectedAuthenticated },
  );
  check(
    "anon holds no table privilege at all",
    grants.filter((row) => row.grantee === "anon").length === 0,
    grants.filter((row) => row.grantee === "anon"),
  );
  const dangerous = ["TRUNCATE", "REFERENCES", "TRIGGER", "MAINTAIN"];
  const leaked: string[] = [];
  for (const table of tables) {
    for (const privilege of dangerous) {
      for (const role of ["authenticated", "anon"]) {
        if (await hasPrivilege(`select has_table_privilege('${role}', 'public.${table.relname}', '${privilege}') as ok`)) {
          leaked.push(`${table.relname}:${role}:${privilege}`);
        }
      }
    }
  }
  check("no API role holds TRUNCATE, REFERENCES, TRIGGER or MAINTAIN", leaked.length === 0, leaked);

  // -------------------------------------------------------- sequence matrix
  const sequences = await rows<{ relname: string }>(
    "select relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'S' order by relname",
  );
  check(
    "the pre-existing sequence probe exists",
    sequences.some((sequence) => sequence.relname === "stage86_legacy_seq"),
    sequences,
  );
  const sequenceLeaks: string[] = [];
  for (const sequence of sequences) {
    for (const role of ["anon", "authenticated"]) {
      for (const sequencePrivilege of ["USAGE", "SELECT", "UPDATE"]) {
        if (
          await hasPrivilege(
            `select has_sequence_privilege('${role}', 'public.${sequence.relname}', '${sequencePrivilege}') as ok`,
          )
        ) {
          sequenceLeaks.push(`${sequence.relname}:${role}:${sequencePrivilege}`);
        }
      }
    }
  }
  check("no API role holds a sequence privilege", sequenceLeaks.length === 0, sequenceLeaks);

  // ------------------------------------------------------ sync ledger rules
  const ledger = await one<{
    sel: boolean;
    ins: boolean;
    upd: boolean;
    del: boolean;
    anon_sel: boolean;
  }>(`
    select has_table_privilege('authenticated', 'public.vault_sync_operations', 'SELECT') as sel,
           has_table_privilege('authenticated', 'public.vault_sync_operations', 'INSERT') as ins,
           has_table_privilege('authenticated', 'public.vault_sync_operations', 'UPDATE') as upd,
           has_table_privilege('authenticated', 'public.vault_sync_operations', 'DELETE') as del,
           has_table_privilege('anon', 'public.vault_sync_operations', 'SELECT') as anon_sel
  `);
  check("the ledger stays readable and appendable", ledger.sel === true && ledger.ins === true, ledger);
  check("the ledger refuses UPDATE and DELETE", ledger.upd === false && ledger.del === false, ledger);
  check("anon cannot read the ledger", ledger.anon_sel === false, ledger);

  // ---------------------------------------------------- RLS owner isolation
  const userA = randomUUID();
  const userB = randomUUID();
  await exec(`
    insert into auth.users (id, email, raw_user_meta_data) values
      ('${userA}', 'stage86-harden-a@example.test', '{"display_name":"Hardening A"}'::jsonb),
      ('${userB}', 'stage86-harden-b@example.test', '{"display_name":"Hardening B"}'::jsonb);
    insert into public.vault_records (user_id, collection, record_id, ciphertext)
      values ('${userA}', 'journal', 'a-1', 'synthetic-ciphertext-a'),
             ('${userB}', 'journal', 'b-1', 'synthetic-ciphertext-b');
    insert into public.vault_sync_operations (user_id, operation_id, collection, record_id, revision)
      values ('${userA}', 'op-a-1', 'journal', 'a-1', 1);
  `);
  const profiles = await one<{ count: number }>(
    "select count(*)::int as count from public.profiles where id in ($1, $2)",
    [userA, userB],
  );
  check("the provisioning trigger still creates both profiles", profiles.count === 2, profiles);

  await exec(`select set_config('request.jwt.claim.sub', '${userA}', false);`);
  await exec("set role authenticated;");
  const ownRecords = await one<{ count: number }>("select count(*)::int as count from public.vault_records");
  const ownLedger = await one<{ count: number }>(
    "select count(*)::int as count from public.vault_sync_operations",
  );
  const foreignRead = await one<{ count: number }>(
    `select count(*)::int as count from public.vault_records where user_id = '${userB}'`,
  );
  await exec("reset role;");
  check("a signed-in user sees only its own vault rows", ownRecords.count === 1, ownRecords);
  check("a signed-in user sees only its own ledger rows", ownLedger.count === 1, ownLedger);
  check("a signed-in user cannot read another account's vault row", foreignRead.count === 0, foreignRead);

  check(
    "a signed-in user can insert its own ledger row",
    await allowedFor(
      "authenticated",
      `insert into public.vault_sync_operations (user_id, operation_id, collection, record_id, revision)
       values ('${userA}', 'op-a-2', 'journal', 'a-1', 2)`,
    ),
  );
  check(
    "a signed-in user cannot insert a ledger row for another account",
    await deniedFor(
      "authenticated",
      `insert into public.vault_sync_operations (user_id, operation_id, collection, record_id, revision)
       values ('${userB}', 'op-b-1', 'journal', 'b-1', 1)`,
    ),
  );
  check(
    "a signed-in user cannot rewrite a ledger row",
    await deniedFor(
      "authenticated",
      `update public.vault_sync_operations set revision = 99 where operation_id = 'op-a-1'`,
    ),
  );
  check(
    "a signed-in user cannot erase a ledger row",
    await deniedFor("authenticated", `delete from public.vault_sync_operations where operation_id = 'op-a-1'`),
  );

  // -------------------------------------------- legitimate server operations
  const userC = randomUUID();
  await exec(`insert into auth.users (id, email) values ('${userC}', 'stage86-harden-c@example.test');`);
  check(
    "the service role can provision an account through its RPC",
    await allowedFor(
      "service_role",
      `select public.create_profile_and_wallet('${userC}', 'Hardening C', null)`,
    ),
  );
  const provisioned = await one<{ profiles: number; wallets: number }>(`
    select (select count(*)::int from public.profiles where id = '${userC}') as profiles,
           (select count(*)::int from public.wallets where user_id = '${userC}') as wallets
  `);
  check("the RPC created exactly one profile and one wallet", provisioned.profiles === 1 && provisioned.wallets === 1, provisioned);

  check(
    "the service role can run the financial overview RPC",
    await allowedFor("service_role", "select public.admin_financial_overview()"),
  );
  check(
    "the service role can run a wallet-maintenance RPC",
    await allowedFor("service_role", `select public.ensure_wallet('${userC}')`),
  );
  check(
    "the service role retains full table access",
    await hasPrivilege("select has_table_privilege('service_role', 'public.wallets', 'SELECT,INSERT,UPDATE,DELETE') as ok"),
  );

  // ----------------------------------------------- future objects defaults
  const probe = async (label: string) => {
    await exec(`
      create or replace function public.stage86_future_probe() returns integer
        language sql as 'select 1';
      create table if not exists public.stage86_future_table (id integer primary key);
      create sequence if not exists public.stage86_future_seq;
    `);
    const result = await one<{
      anon_direct: boolean;
      auth_direct: boolean;
      service_exec: boolean;
      public_exec: boolean;
      anon_table: boolean;
      auth_select: boolean;
      auth_insert: boolean;
      auth_update: boolean;
      auth_delete: boolean;
      anon_seq: boolean;
      auth_seq: boolean;
      service_seq: boolean;
    }>(`
      select
        exists (
          select 1 from pg_proc p, aclexplode(p.proacl) a join pg_roles r on r.oid = a.grantee
           where p.oid = 'public.stage86_future_probe()'::regprocedure
             and r.rolname = 'anon' and a.privilege_type = 'EXECUTE'
        ) as anon_direct,
        exists (
          select 1 from pg_proc p, aclexplode(p.proacl) a join pg_roles r on r.oid = a.grantee
           where p.oid = 'public.stage86_future_probe()'::regprocedure
             and r.rolname = 'authenticated' and a.privilege_type = 'EXECUTE'
        ) as auth_direct,
        has_function_privilege('service_role', 'public.stage86_future_probe()', 'EXECUTE') as service_exec,
        exists (
          select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
           where p.oid = 'public.stage86_future_probe()'::regprocedure
             and a.grantee = 0 and a.privilege_type = 'EXECUTE'
        ) as public_exec,
        has_table_privilege('anon', 'public.stage86_future_table', 'SELECT') as anon_table,
        has_table_privilege('authenticated', 'public.stage86_future_table', 'SELECT') as auth_select,
        has_table_privilege('authenticated', 'public.stage86_future_table', 'INSERT') as auth_insert,
        has_table_privilege('authenticated', 'public.stage86_future_table', 'UPDATE') as auth_update,
        has_table_privilege('authenticated', 'public.stage86_future_table', 'DELETE') as auth_delete,
        has_sequence_privilege('anon', 'public.stage86_future_seq', 'USAGE') as anon_seq,
        has_sequence_privilege('authenticated', 'public.stage86_future_seq', 'USAGE') as auth_seq,
        has_sequence_privilege('service_role', 'public.stage86_future_seq', 'USAGE') as service_seq
    `);
    check(`${label}: a future function has no anon grant`, result.anon_direct === false);
    check(`${label}: a future function has no authenticated grant`, result.auth_direct === false);
    // PostgreSQL re-applies its built-in EXECUTE-to-PUBLIC whenever a function
    // default ACL already exists, and an ACL cannot express a PUBLIC denial.
    // The repository's convention closes that path on every function, below.
    check(`${label}: PostgreSQL's built-in PUBLIC grant remains`, result.public_exec === true);
    check(`${label}: a future function is executable by service_role`, result.service_exec === true);
    check(`${label}: a future table grants anon nothing`, result.anon_table === false);
    check(
      `${label}: a future table is read-only for authenticated`,
      result.auth_select === true && !result.auth_insert && !result.auth_update && !result.auth_delete,
      result,
    );
    check(`${label}: a future sequence grants neither API role anything`, !result.anon_seq && !result.auth_seq);
    check(`${label}: a future sequence is usable by service_role`, result.service_seq === true);
  };
  await probe("defaults");

  // Every migration in this repository pairs a new function with an explicit
  // `revoke all ... from public`, which is what closes PostgreSQL's built-in
  // PUBLIC grant on a function the default ACL cannot deny.
  await exec(`
    create function public.stage86_convention_probe() returns integer
      language sql as 'select 1';
    revoke all on function public.stage86_convention_probe() from public;
    grant execute on function public.stage86_convention_probe() to service_role;
  `);
  const convention = await one<{ anon: boolean; auth: boolean; service: boolean }>(`
    select has_function_privilege('anon', 'public.stage86_convention_probe()', 'EXECUTE') as anon,
           has_function_privilege('authenticated', 'public.stage86_convention_probe()', 'EXECUTE') as auth,
           has_function_privilege('service_role', 'public.stage86_convention_probe()', 'EXECUTE') as service
  `);
  check(
    "the migration convention closes a newly created function to the API roles",
    convention.anon === false && convention.auth === false && convention.service === true,
    convention,
  );

  await exec(`
    drop function if exists public.stage86_convention_probe();
    drop function if exists public.stage86_future_probe();
    drop table if exists public.stage86_future_table;
    drop sequence if exists public.stage86_future_seq;
  `);

  // ----------------------------------------------------- idempotency + down
  await exec(fs.readFileSync(path.join(MIGRATION_DIR, HARDENING), "utf8"));
  const afterRerun = await one<{ anon: number; auth: number; admin: boolean }>(`
    select (select count(*)::int from pg_proc p
             join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public'
              and has_function_privilege('anon', p.oid, 'EXECUTE')) as anon,
           (select count(*)::int from pg_proc p
             join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public'
              and has_function_privilege('authenticated', p.oid, 'EXECUTE')) as auth,
           public.is_admin() is not null as admin
  `);
  check("re-running migration 14 changes nothing", afterRerun.anon === 0 && afterRerun.auth === 1, afterRerun);

  await exec(fs.readFileSync(path.join(ROLLBACK_DIR, HARDENING.replace(/\.sql$/, ".down.sql")), "utf8"));
  await exec(`
    create table public.stage86_down_table (id integer primary key);
    create sequence public.stage86_down_seq;
    create function public.stage86_down_probe() returns integer language sql as 'select 1';
  `);
  const restored = await one<{
    auth_fn: boolean;
    anon_fn: boolean;
    auth_upd: boolean;
    anon_table: boolean;
    auth_down_fn: boolean;
    anon_seq: boolean;
  }>(`
    select has_function_privilege('authenticated', 'public.reserve_credits(uuid,text,text)'::regprocedure, 'EXECUTE') as auth_fn,
           has_function_privilege('anon', 'public.admin_financial_overview()'::regprocedure, 'EXECUTE') as anon_fn,
           has_table_privilege('authenticated', 'public.vault_sync_operations', 'UPDATE') as auth_upd,
           has_table_privilege('anon', 'public.stage86_down_table', 'SELECT') as anon_table,
           has_function_privilege('authenticated', 'public.stage86_down_probe()', 'EXECUTE') as auth_down_fn,
           has_sequence_privilege('anon', 'public.stage86_down_seq', 'USAGE') as anon_seq
  `);
  check("the down file restores the pre-hardening function grants", restored.auth_fn && restored.anon_fn, restored);
  check("the down file restores ledger UPDATE", restored.auth_upd, restored);
  check(
    "the down file restores the anon table, sequence and function defaults",
    restored.anon_table && restored.anon_seq && restored.auth_down_fn,
    restored,
  );

  await exec(`
    drop table if exists public.stage86_down_table;
    drop sequence if exists public.stage86_down_seq;
    drop function if exists public.stage86_down_probe();
  `);
  await exec(fs.readFileSync(path.join(MIGRATION_DIR, HARDENING), "utf8"));
  const rehardened = await one<{ anon: number; auth: number; upd: boolean }>(`
    select (select count(*)::int from pg_proc p
             join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public'
              and has_function_privilege('anon', p.oid, 'EXECUTE')) as anon,
           (select count(*)::int from pg_proc p
             join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public'
              and has_function_privilege('authenticated', p.oid, 'EXECUTE')) as auth,
           has_table_privilege('authenticated', 'public.vault_sync_operations', 'UPDATE') as upd
  `);
  check("re-applying migration 14 over its rollback restores the hardening", rehardened.anon === 0 && rehardened.auth === 1 && rehardened.upd === false, rehardened);

  // ------------------------------------------------------------ data intact
  const counts = await one<{ users: number; records: number; ledger: number }>(`
    select (select count(*)::int from auth.users) as users,
           (select count(*)::int from public.vault_records) as records,
           (select count(*)::int from public.vault_sync_operations) as ledger
  `);
  check("no row was created or removed by the privilege changes", counts.users === 3 && counts.records === 2 && counts.ledger === 2, counts);
} catch (error) {
  failed += 1;
  console.error(`FAIL  ${error instanceof Error ? error.stack || error.message : String(error)}`);
}

console.log(`\nStage 8.6 privilege hardening: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exitCode = 1;
