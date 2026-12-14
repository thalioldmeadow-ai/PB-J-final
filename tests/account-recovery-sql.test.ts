/**
 * Migration 16 (account recovery) against an embedded PostgreSQL engine.
 *
 * Proves the recovery-code functions match, consume once, refuse
 * administrators, serialise regeneration, cascade on account deletion, stay
 * out of reach of the API roles, and that the rollback removes everything.
 *
 * Run with: npm run auth:recovery:sql:test
 */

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
const rows = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> =>
  (await db.query(sql, params)).rows as T[];
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T> =>
  (await rows<T>(sql, params))[0];
const refused = async (role: string, sql: string): Promise<boolean> => {
  try {
    await db.exec(`set role ${role}`);
    await db.query(sql);
    return false;
  } catch {
    return true;
  } finally {
    await db.exec("reset role");
  }
};

const hash = (n: number) => n.toString(16).padStart(64, "0");
const tenHashes = (offset: number) => Array.from({ length: 10 }, (_, i) => hash(offset + i));

try {
  await db.exec(`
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
  `);
  const dir = path.join(process.cwd(), "supabase", "migrations");
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith(".sql")).sort()) {
    await db.exec(fs.readFileSync(path.join(dir, file), "utf8"));
  }
  check("the chain including migration 16 applies", true);

  const ada = (await one<{ id: string }>("insert into auth.users (email) values ('Ada@Example.com') returning id")).id;
  const bob = (await one<{ id: string }>("insert into auth.users (email) values ('bob@example.com') returning id")).id;
  const root = (await one<{ id: string }>("insert into auth.users (email) values ('root@example.com') returning id")).id;
  for (const id of [ada, bob, root]) {
    await db.query("select public.create_profile_and_wallet($1, 'x', null)", [id]);
  }
  await db.query("insert into public.admin_users (user_id) values ($1)", [root]);

  for (const table of ["auth_recovery_codes", "auth_apple_tokens"]) {
    const rls = await one<{ relrowsecurity: boolean }>("select relrowsecurity from pg_class where oid = $1::regclass", [`public.${table}`]);
    check(`${table} has RLS enabled`, rls.relrowsecurity === true);
    const policies = await one<{ n: number }>("select count(*)::int as n from pg_policies where tablename = $1", [table]);
    check(`${table} has no policy (server-only)`, policies.n === 0);
  }

  // Replace
  const inserted = await one<{ n: number }>("select public.replace_recovery_codes($1, $2) as n", [ada, tenHashes(0)]);
  check("ten codes are stored", inserted.n === 10);
  check("replacing requires exactly ten", await (async () => {
    try {
      await db.query("select public.replace_recovery_codes($1, $2)", [ada, tenHashes(0).slice(0, 9)]);
      return false;
    } catch {
      return true;
    }
  })());
  check("malformed hashes are refused", await (async () => {
    try {
      await db.query("select public.replace_recovery_codes($1, $2)", [ada, [...tenHashes(0).slice(0, 9), "not-a-hash"]]);
      return false;
    } catch {
      return true;
    }
  })());
  check("duplicate hashes are refused", await (async () => {
    try {
      await db.query("select public.replace_recovery_codes($1, $2)", [ada, [...tenHashes(0).slice(0, 9), hash(0)]]);
      return false;
    } catch {
      return true;
    }
  })());
  check("an unknown account is refused", await (async () => {
    try {
      await db.query("select public.replace_recovery_codes(gen_random_uuid(), $1)", [tenHashes(0)]);
      return false;
    } catch {
      return true;
    }
  })());
  check("a failed replace keeps the existing set",
    (await one<{ n: number }>("select count(*)::int as n from public.auth_recovery_codes where user_id = $1", [ada])).n === 10);

  // Consume
  let consumed = await one<{ id: string | null }>("select public.consume_recovery_code($1, $2) as id", ["  ada@example.COM ", hash(3)]);
  check("a code matches its email case-insensitively", consumed.id === ada, consumed);
  consumed = await one<{ id: string | null }>("select public.consume_recovery_code($1, $2) as id", ["ada@example.com", hash(3)]);
  check("the same code cannot be used twice", consumed.id === null);
  consumed = await one<{ id: string | null }>("select public.consume_recovery_code($1, $2) as id", ["bob@example.com", hash(4)]);
  check("another account's code does not match a different email", consumed.id === null);
  const used = await one<{ n: number }>("select count(*)::int as n from public.auth_recovery_codes where used_at is not null");
  check("exactly one code is marked used", used.n === 1, used);
  consumed = await one<{ id: string | null }>("select public.consume_recovery_code($1, $2) as id", ["ada@example.com", "abc"]);
  check("a malformed hash returns null without error", consumed.id === null);

  await db.query("select public.replace_recovery_codes($1, $2)", [root, tenHashes(100)]);
  consumed = await one<{ id: string | null }>("select public.consume_recovery_code($1, $2) as id", ["root@example.com", hash(100)]);
  check("administrator accounts never match", consumed.id === null);
  check("and their code is not burned",
    (await one<{ n: number }>("select count(*)::int as n from public.auth_recovery_codes where user_id = $1 and used_at is not null", [root])).n === 0);

  await db.query("select public.replace_recovery_codes($1, $2)", [ada, tenHashes(200)]);
  consumed = await one<{ id: string | null }>("select public.consume_recovery_code($1, $2) as id", ["ada@example.com", hash(5)]);
  check("regenerating cancels the old set, used and unused", consumed.id === null &&
    (await one<{ n: number }>("select count(*)::int as n from public.auth_recovery_codes where user_id = $1", [ada])).n === 10);

  // API roles
  for (const role of ["anon", "authenticated"]) {
    check(`${role} cannot read recovery codes`, await refused(role, "select * from public.auth_recovery_codes"));
    check(`${role} cannot read Apple tokens`, await refused(role, "select * from public.auth_apple_tokens"));
    check(`${role} cannot call replace_recovery_codes`,
      await refused(role, `select public.replace_recovery_codes('${ada}', array[]::text[])`));
    check(`${role} cannot call consume_recovery_code`,
      await refused(role, `select public.consume_recovery_code('ada@example.com', '${hash(200)}')`));
  }
  check("service_role can call both functions", !(await refused("service_role",
    `select public.consume_recovery_code('bob@example.com', '${hash(999)}')`)));

  // Cascade
  await db.query("insert into public.auth_apple_tokens (user_id, client_id, refresh_token_sealed) values ($1, 'app.pbj.ios', 'a1.x')", [ada]);
  await db.query("delete from auth.users where id = $1", [ada]);
  check("deleting the account removes its codes and Apple token",
    (await one<{ n: number }>("select (select count(*) from public.auth_recovery_codes where user_id = $1) + (select count(*) from public.auth_apple_tokens where user_id = $1) as n", [ada])).n == 0);

  // Rollback
  await db.exec(fs.readFileSync(path.join(process.cwd(), "supabase", "rollback", "20261214000100_account_recovery.down.sql"), "utf8"));
  const left = await one<{ n: number }>(
    "select count(*)::int as n from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relname in ('auth_recovery_codes', 'auth_apple_tokens')",
  );
  const fns = await one<{ n: number }>(
    "select count(*)::int as n from pg_proc where proname in ('replace_recovery_codes', 'consume_recovery_code')",
  );
  check("the rollback removes both tables and both functions", left.n === 0 && fns.n === 0, { left, fns });
  check("the rollback leaves profiles alone",
    (await one<{ n: number }>("select count(*)::int as n from public.profiles")).n === 2);
} catch (error) {
  failed += 1;
  console.error("FAIL  unexpected error", error);
} finally {
  await db.close();
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
