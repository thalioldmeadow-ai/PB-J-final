/**
 * Account deletion versus the append-only administrator audit log.
 *
 * Replays the real migration files into an embedded PostgreSQL-compatible
 * engine, creates disposable accounts, writes real audit rows through the
 * service-role RPC, deletes the accounts the same way GoTrue's admin API does
 * (a cascade from auth.users), and checks:
 *
 *   - the deletion succeeds and every personal row is gone;
 *   - the audit rows survive, with evidence intact and references redacted;
 *   - one `account.deleted` system row records each deletion;
 *   - the redaction is one-way (no re-pointing, no repopulating);
 *   - ordinary users cannot touch audit rows at all;
 *   - no table keeps a reference to the deleted accounts.
 *
 * Disposable data only. This never contacts a hosted project.
 *
 * Run with: npm run accounts:deletion:test
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";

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

const rejects = async (name: string, fn: () => Promise<unknown>, expected?: RegExp) => {
  let message = "";
  try {
    await fn();
  } catch (error) {
    message = String((error as Error).message || error);
  }
  const rejected = message !== "";
  check(name, rejected && (!expected || expected.test(message)), { message });
};

const db = new PGlite();

const rows = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => {
  const result = await db.query(sql, params);
  return result.rows as T[];
};

const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T> => {
  const result = await rows<T>(sql, params);
  return result[0];
};

const exec = (sql: string) => db.exec(sql);

const asRoot = async () => {
  await exec("reset role; select set_config('request.jwt.claim.sub', '', false);");
};

const asService = async () => {
  await exec("reset role; select set_config('request.jwt.claim.sub', '', false); set role service_role;");
};

const asUser = async (userId: string) => {
  assert.match(userId, /^[0-9a-f-]{36}$/i);
  await exec(
    `reset role; select set_config('request.jwt.claim.sub', '${userId}', false); set role authenticated;`,
  );
};

const createUser = async (label: string): Promise<string> => {
  await asRoot();
  const id = randomUUID();
  await rows("insert into auth.users (id, email, raw_user_meta_data) values ($1, $2, $3::jsonb)", [
    id,
    `${label}-${id.slice(0, 8)}@example.test`,
    JSON.stringify({ display_name: label }),
  ]);
  return id;
};

const bootstrap = `
  create schema if not exists auth;

  create table auth.users (
    id uuid primary key default gen_random_uuid(),
    email text,
    raw_user_meta_data jsonb not null default '{}'::jsonb,
    created_at timestamptz not null default now()
  );

  create or replace function auth.uid()
  returns uuid
  language sql
  stable
  as $$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
  $$;

  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;

  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated, service_role;
`;

// Every column that can still point at a profile. A residual value after the
// deletion means cleanup was incomplete.
const REFERENCES: Array<{ table: string; column: string }> = [
  { table: "profiles", column: "id" },
  { table: "admin_users", column: "user_id" },
  { table: "admin_users", column: "created_by" },
  { table: "wallets", column: "user_id" },
  { table: "credit_requests", column: "user_id" },
  { table: "credit_transactions", column: "user_id" },
  { table: "subscriptions", column: "user_id" },
  { table: "billing_customer_aliases", column: "user_id" },
  { table: "revenuecat_events", column: "matched_user_id" },
  { table: "ai_usage_events", column: "user_id" },
  { table: "ai_usage_daily", column: "user_id" },
  { table: "ai_spend_reservations", column: "user_id" },
  { table: "ai_settings", column: "updated_by" },
  { table: "vault_records", column: "user_id" },
  { table: "legacy_credit_imports", column: "user_id" },
  { table: "admin_audit_log", column: "admin_user_id" },
  { table: "admin_audit_log", column: "target_user_id" },
];

const residualsFor = async (userId: string) => {
  const found: string[] = [];
  for (const reference of REFERENCES) {
    const exists = await one<{ present: boolean }>(
      `select exists (
         select 1 from information_schema.columns
          where table_schema = 'public' and table_name = $1 and column_name = $2
       ) as present`,
      [reference.table, reference.column],
    );
    if (!exists.present) continue;
    const counted = await one<{ count: string }>(
      `select count(*)::text as count from public.${reference.table} where ${reference.column} = $1`,
      [userId],
    );
    if (counted.count !== "0") found.push(`${reference.table}.${reference.column}=${counted.count}`);
  }
  return found;
};

try {
  await exec(bootstrap);

  const migrationDir = path.join(process.cwd(), "supabase", "migrations");
  const migrations = fs
    .readdirSync(migrationDir)
    .filter((name) => name.endsWith(".sql"))
    .sort();

  for (const migration of migrations) {
    await exec(fs.readFileSync(path.join(migrationDir, migration), "utf8"));
  }
  check("all migration files apply", migrations.length === 14, migrations);

  await asRoot();
  const triggerPresent = await one<{ name: string | null }>(`
    select tgname as name from pg_trigger
     where tgrelid = 'public.profiles'::regclass
       and tgname = 'profiles_redact_audit_references'
  `);
  check("profile deletion redaction trigger is installed", triggerPresent?.name === "profiles_redact_audit_references");

  // ------------------------------------------------ disposable fixtures

  const adminId = await createUser("delete-admin");
  const targetId = await createUser("delete-target");
  const bystanderId = await createUser("delete-bystander");

  await asRoot();
  await rows("insert into public.admin_users (user_id) values ($1)", [adminId]);

  // A real audit row through the real RPC: admin actor, target account, and
  // both the uuid reference and the text snapshot populated.
  await asService();
  const audit = await one<{ id: string }>(
    `select public.record_admin_audit(
       p_admin_user_id => $1::uuid,
       p_actor_type => 'admin_user',
       p_actor_id => $1::text,
       p_action => 'credits.adjust',
       p_target_user_id => $2::uuid,
       p_target_user_ref => $2::text,
       p_success => true,
       p_request_id => $3,
       p_metadata => '{"delta":25,"reason":"deletion fixture"}'::jsonb
     ) as id`,
    [adminId, targetId, `req-${randomUUID().replace(/-/g, "").slice(0, 16)}`],
  );
  const before = await one<any>("select * from public.admin_audit_log where id = $1", [audit.id]);
  check(
    "audit row records both accounts and both reference forms",
    before.admin_user_id === adminId
      && before.target_user_id === targetId
      && before.actor_id === adminId
      && before.target_user_ref === targetId,
    before,
  );

  // A second audit row that must stay untouched: it mentions the bystander.
  await asService();
  await one(
    `select public.record_admin_audit(
       p_admin_user_id => $1::uuid,
       p_actor_type => 'admin_user',
       p_actor_id => $1::text,
       p_action => 'credits.plan.change',
       p_target_user_id => $2::uuid,
       p_target_user_ref => $2::text,
       p_success => true,
       p_metadata => '{}'::jsonb
     ) as id`,
    [adminId, bystanderId],
  );

  const auditCountBefore = await one<{ count: string }>("select count(*)::text as count from public.admin_audit_log");
  check("fixtures wrote two audit rows", auditCountBefore.count === "2", auditCountBefore);

  // -------- deletion the way GoTrue's admin.deleteUser() does it: cascade

  await asRoot();
  const deleted = await rows("delete from auth.users where id in ($1, $2) returning id", [adminId, targetId]);
  check("deleting the referenced accounts succeeds", deleted.length === 2, deleted.length);

  // ------------------------------------------------- cleanup completeness

  const profileLeft = await one<{ count: string }>(
    "select count(*)::text as count from public.profiles where id in ($1, $2)",
    [adminId, targetId],
  );
  const walletLeft = await one<{ count: string }>(
    "select count(*)::text as count from public.wallets where user_id in ($1, $2)",
    [adminId, targetId],
  );
  const adminRowLeft = await one<{ count: string }>(
    "select count(*)::text as count from public.admin_users where user_id in ($1, $2)",
    [adminId, targetId],
  );
  check(
    "profiles, wallets and administrator rows are gone",
    profileLeft.count === "0" && walletLeft.count === "0" && adminRowLeft.count === "0",
    { profileLeft: profileLeft.count, walletLeft: walletLeft.count, adminRowLeft: adminRowLeft.count },
  );

  const residuals = [...(await residualsFor(adminId)), ...(await residualsFor(targetId))];
  check("no table keeps a reference to either deleted account", residuals.length === 0, residuals);

  // ------------------------------------------------ audit preservation

  const after = await one<any>("select * from public.admin_audit_log where id = $1", [audit.id]);
  check("the audit row itself is preserved", Boolean(after));
  check(
    "audit evidence columns are byte-identical",
    after.action === before.action
      && after.actor_type === before.actor_type
      && after.success === before.success
      && after.error_code === before.error_code
      && after.request_id === before.request_id
      && after.created_at.getTime() === before.created_at.getTime()
      && JSON.stringify(after.metadata) === JSON.stringify(before.metadata),
    { before, after },
  );
  check(
    "all four account references are redacted",
    after.admin_user_id === null
      && after.target_user_id === null
      && after.actor_id === null
      && after.target_user_ref === null,
    after,
  );

  const tombstones = await rows<any>(
    "select * from public.admin_audit_log where action = 'account.deleted' order by created_at",
  );
  check(
    "each deletion wrote one account.deleted system row",
    tombstones.length === 2
      && tombstones.every(
        (row) => row.actor_type === "system"
          && row.actor_id === "account_deletion"
          && row.success === true
          && Number(row.metadata.audit_rows_redacted) >= 1,
      ),
    tombstones,
  );
  check(
    "tombstones identify no account",
    tombstones.every((row) => row.admin_user_id === null && row.target_user_id === null && row.target_user_ref === null),
    tombstones,
  );
  check(
    "the unrelated audit row kept its references",
    (await one<any>("select * from public.admin_audit_log where action = 'credits.plan.change'")).target_user_id ===
      bystanderId,
  );

  // -------------------------------------------------- immutability rules

  await asService();
  await rejects(
    "the service role still cannot change an action",
    () => exec("update public.admin_audit_log set action = 'tampered'"),
    /append_only/,
  );
  await rejects(
    "the service role still cannot change metadata",
    () => exec(`update public.admin_audit_log set metadata = '{"forged":true}'::jsonb`),
    /append_only/,
  );
  await rejects(
    "the service role still cannot change the timestamp",
    () => exec("update public.admin_audit_log set created_at = now() - interval '1 day'"),
    /append_only/,
  );
  await rejects(
    "a redacted reference cannot be repopulated",
    () => exec(`update public.admin_audit_log set target_user_ref = '${bystanderId}'`),
    /append_only/,
  );
  await rejects(
    "a reference cannot be re-pointed at another account",
    () => exec(`update public.admin_audit_log set target_user_id = '${bystanderId}'`),
    /append_only/,
  );
  await rejects(
    "the service role still cannot delete an audit row",
    () => exec("delete from public.admin_audit_log"),
    /append_only/,
  );
  await rejects(
    "the service role still cannot truncate the audit table",
    () => exec("truncate table public.admin_audit_log"),
  );

  await asRoot();
  await rows("insert into public.admin_users (user_id) values ($1)", [bystanderId]);
  await asUser(bystanderId);
  await rejects(
    "an authenticated user cannot read the audit log",
    () => rows("select * from public.admin_audit_log"),
  );
  await rejects(
    "an authenticated user cannot insert an audit row",
    () => rows("insert into public.admin_audit_log (action) values ('forged')"),
  );
  await rejects(
    "an authenticated user cannot update an audit row",
    () => exec("update public.admin_audit_log set actor_id = null"),
  );
  await rejects(
    "an authenticated user cannot delete an audit row",
    () => exec("delete from public.admin_audit_log"),
  );
  await rejects(
    "an authenticated user cannot call the redaction trigger function",
    () => rows("select public.redact_account_audit_references()"),
  );

  // A second deletion must be harmless (idempotent cleanup).
  await asRoot();
  const deletedAgain = await rows("delete from auth.users where id = $1 returning id", [adminId]);
  check("repeating the deletion affects nothing", deletedAgain.length === 0);

  await asRoot();
  const finalCount = await one<{ count: string }>("select count(*)::text as count from public.admin_audit_log");
  check(
    "audit history grew only by the tombstones",
    Number(finalCount.count) === 4,
    finalCount,
  );

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) process.exitCode = 1;
} catch (error) {
  console.error("FATAL", error);
  process.exitCode = 1;
} finally {
  await db.close();
}
