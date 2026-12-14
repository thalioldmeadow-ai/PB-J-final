/**
 * Stage 8.6 migration review against an embedded PostgreSQL-compatible engine.
 *
 * This proves ordering, constraints, RLS, ownership and rollback on a fresh
 * synthetic schema. It does not connect to Supabase and does not use real data.
 */

import assert from "node:assert/strict";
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

const bootstrap = `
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
  do $$
  begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
  end $$;
  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated, service_role;
`;

try {
  await exec(bootstrap);
  const migrationDir = path.join(process.cwd(), "supabase", "migrations");
  const migrations = fs.readdirSync(migrationDir).filter((name) => name.endsWith(".sql")).sort();
  check("16 reviewed migrations are present", migrations.length === 16, migrations);
  for (const migration of migrations) {
    await exec(fs.readFileSync(path.join(migrationDir, migration), "utf8"));
  }
  check("the full migration chain applies to a fresh schema", true);

  const tables = await rows<{ table_name: string }>(
    "select table_name from information_schema.tables where table_schema = 'public' and table_name = any($1::text[])",
    [["vault_key_wraps", "vault_devices", "vault_sync_operations"]],
  );
  check("all three sync tables exist", tables.length === 3, tables);

  for (const table of ["vault_key_wraps", "vault_devices", "vault_sync_operations"]) {
    const rls = await one<{ relrowsecurity: boolean }>(
      "select relrowsecurity from pg_class where oid = $1::regclass",
      [`public.${table}`],
    );
    check(`${table} has RLS enabled`, rls.relrowsecurity === true);
    const fk = await rows<{ ref_schema: string; ref_table: string; delete_rule: string }>(
      `select ccu.table_schema as ref_schema, ccu.table_name as ref_table, rc.delete_rule
         from information_schema.table_constraints tc
         join information_schema.constraint_column_usage ccu on ccu.constraint_name = tc.constraint_name
         join information_schema.referential_constraints rc on rc.constraint_name = tc.constraint_name
        where tc.table_schema = 'public' and tc.table_name = $1 and tc.constraint_type = 'FOREIGN KEY'`,
      [table],
    );
    check(
      `${table} cascades from auth.users`,
      fk.some(
        (row) =>
          row.ref_schema === "auth" && row.ref_table === "users" && row.delete_rule === "CASCADE",
      ),
      fk,
    );
  }

  const policies = await rows<{ tablename: string; count: number }>(
    "select tablename, count(*)::int as count from pg_policies where schemaname = 'public' and tablename = any($1::text[]) group by tablename",
    [["vault_key_wraps", "vault_devices", "vault_sync_operations"]],
  );
  const policyCounts = Object.fromEntries(policies.map((row) => [row.tablename, Number(row.count)]));
  check("key wraps has four owner policies", policyCounts.vault_key_wraps === 4, policyCounts);
  check("devices has four owner policies", policyCounts.vault_devices === 4, policyCounts);
  check("operation ledger has two owner policies", policyCounts.vault_sync_operations === 2, policyCounts);

  const opsPrivileges = await one<{ can_insert: boolean; can_update: boolean; can_delete: boolean }>(
    `select has_table_privilege('authenticated', 'public.vault_sync_operations', 'INSERT') as can_insert,
            has_table_privilege('authenticated', 'public.vault_sync_operations', 'UPDATE') as can_update,
            has_table_privilege('authenticated', 'public.vault_sync_operations', 'DELETE') as can_delete`,
  );
  check("authenticated can insert ledger rows", opsPrivileges.can_insert === true);
  check("authenticated cannot update ledger rows", opsPrivileges.can_update === false);
  check("authenticated cannot delete ledger rows", opsPrivileges.can_delete === false);
  const anonPrivileges = await one<{ can_select: boolean; can_insert: boolean }>(
    `select has_table_privilege('anon', 'public.vault_key_wraps', 'SELECT') as can_select,
            has_table_privilege('anon', 'public.vault_devices', 'INSERT') as can_insert`,
  );
  check("anon has no key-wrap SELECT", anonPrivileges.can_select === false);
  check("anon has no device INSERT", anonPrivileges.can_insert === false);

  const existing = await rows<{ column_name: string }>(
    "select column_name from information_schema.columns where table_schema = 'public' and table_name = 'vault_records'",
  );
  const columns = new Set(existing.map((row) => row.column_name));
  for (const column of ["collection", "record_id", "ciphertext", "revision", "client_updated_at", "deleted_at"]) {
    check(`vault_records keeps ${column}`, columns.has(column));
  }

  const userId = randomUUID();
  await exec(
    `insert into auth.users (id, email, raw_user_meta_data)
     values ('${userId}', 'stage86-synthetic@example.test', '{"display_name":"Stage 86 Synthetic"}'::jsonb);`,
  );
  const profile = await one<{ count: number }>("select count(*)::int as count from public.profiles where id = $1", [userId]);
  check("the existing profile trigger still creates a profile", profile.count === 1);
  await exec(
    `insert into public.vault_key_wraps (user_id, method, key_version, wrapped)
       values ('${userId}', 'recovery', 1, '{"v":1,"alg":"A256GCM","iv":"0000000000000000","ct":"ciphertext"}'::jsonb);
     insert into public.vault_devices (user_id, device_id, label, key_version)
       values ('${userId}', 'stage86-device-1', 'Synthetic device', 1);
     insert into public.vault_sync_operations (user_id, operation_id, collection, record_id, revision)
       values ('${userId}', 'stage86-op-1', 'journal', 'entry-1', 1);
     insert into public.vault_records (user_id, collection, record_id, ciphertext)
       values ('${userId}', 'journal', 'entry-1', 'synthetic-ciphertext');`,
  );
  check("synthetic rows insert against the existing schema", true);
  await exec(`delete from auth.users where id = '${userId}';`);
  const remaining = await one<{ wraps: number; devices: number; operations: number; records: number; profiles: number }>(
    `select
       (select count(*)::int from public.vault_key_wraps where user_id = $1) as wraps,
       (select count(*)::int from public.vault_devices where user_id = $1) as devices,
       (select count(*)::int from public.vault_sync_operations where user_id = $1) as operations,
       (select count(*)::int from public.vault_records where user_id = $1) as records,
       (select count(*)::int from public.profiles where id = $1) as profiles`,
    [userId],
  );
  check("deleting the auth user cascades wraps, devices, ledger, vault and profile", Object.values(remaining).every((value) => Number(value) === 0), remaining);

  // Migration 15: revocation state that survives a device re-enrolling.
  const deviceColumns = await rows<{ column_name: string; data_type: string; is_nullable: string }>(
    "select column_name, data_type, is_nullable from information_schema.columns where table_schema = 'public' and table_name = 'vault_devices'",
  );
  const revokedColumn = deviceColumns.find((row) => row.column_name === "revoked_at");
  check(
    "devices store a nullable revocation time",
    revokedColumn?.data_type === "timestamp with time zone" && revokedColumn?.is_nullable === "YES",
    revokedColumn,
  );
  const activeIndex = await rows<{ indexname: string }>(
    "select indexname from pg_indexes where schemaname = 'public' and tablename = 'vault_devices' and indexname = 'vault_devices_user_active_idx'",
  );
  check("the active-device index exists", activeIndex.length === 1, activeIndex);

  const revokeUser = randomUUID();
  await exec(
    `insert into auth.users (id, email) values ('${revokeUser}', 'stage86-revoke@example.test');
     insert into public.vault_devices (user_id, device_id, label, key_version)
       values ('${revokeUser}', 'stage86-revoke-device', 'Synthetic device', 1);`,
  );
  await exec(
    `update public.vault_devices set revoked_at = now() where user_id = '${revokeUser}' and device_id = 'stage86-revoke-device';`,
  );
  // The client re-registers on every unlock with an upsert that sets only the
  // key version and last-seen time. It must not clear the revocation.
  await exec(
    `update public.vault_devices set key_version = 2, last_seen_at = now()
       where user_id = '${revokeUser}' and device_id = 'stage86-revoke-device';`,
  );
  const afterReenrol = await one<{ revoked: boolean; version: number }>(
    `select revoked_at is not null as revoked, key_version as version from public.vault_devices
       where user_id = '${revokeUser}' and device_id = 'stage86-revoke-device'`,
  );
  check("a re-enrolment update cannot clear a revocation", afterReenrol.revoked === true && Number(afterReenrol.version) === 2, afterReenrol);
  await exec(`delete from auth.users where id = '${revokeUser}';`);

  await exec(
    fs.readFileSync(
      path.join(process.cwd(), "supabase", "rollback", "20261119000100_device_revocation.down.sql"),
      "utf8",
    ),
  );
  const afterRevocationDown = await rows<{ column_name: string }>(
    "select column_name from information_schema.columns where table_schema = 'public' and table_name = 'vault_devices'",
  );
  check(
    "the revocation rollback removes only the column and index",
    !afterRevocationDown.some((row) => row.column_name === "revoked_at")
      && afterRevocationDown.some((row) => row.column_name === "device_id"),
    afterRevocationDown.map((row) => row.column_name),
  );

  const downPath = path.join(
    process.cwd(),
    "supabase",
    "rollback",
    "20261117000100_personal_data_sync.down.sql",
  );
  await exec(fs.readFileSync(downPath, "utf8"));
  const afterDown = await rows<{ table_name: string }>(
    "select table_name from information_schema.tables where table_schema = 'public' and table_name = any($1::text[])",
    [["vault_key_wraps", "vault_devices", "vault_sync_operations", "vault_records"]],
  );
  const afterNames = afterDown.map((row) => row.table_name);
  check("rollback removes only the three sync tables", JSON.stringify(afterNames) === JSON.stringify(["vault_records"]), afterNames);
} catch (error) {
  failed += 1;
  console.error(`FAIL  ${error instanceof Error ? error.stack || error.message : String(error)}`);
}

console.log(`\nStage 8.6 migration test: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exitCode = 1;
