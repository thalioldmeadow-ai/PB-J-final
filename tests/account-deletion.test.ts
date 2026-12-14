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
  { table: "ai_spend_rejections", column: "user_id" },
  { table: "ai_settings", column: "updated_by" },
  { table: "vault_records", column: "user_id" },
  { table: "vault_devices", column: "user_id" },
  { table: "vault_key_wraps", column: "user_id" },
  { table: "vault_sync_operations", column: "user_id" },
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
  check("all migration files apply", migrations.length === 16, migrations);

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

  // Every encrypted-sync table gets a row for the target account, including a
  // device that was already revoked, so the cascade has to clear all of them.
  await asRoot();
  await rows(
    `insert into public.vault_records (user_id, collection, record_id, ciphertext)
     values ($1, 'journal', 'entry-1', 'synthetic-ciphertext')`,
    [targetId],
  );
  await rows(
    `insert into public.vault_key_wraps (user_id, method, key_version, wrapped)
     values ($1, 'recovery', 1, '{"v":1,"alg":"A256GCM","ct":"synthetic"}'::jsonb)`,
    [targetId],
  );
  await rows(
    `insert into public.vault_devices (user_id, device_id, label, key_version, revoked_at)
     values ($1, 'syntheticdevice01', 'Synthetic device', 1, now())`,
    [targetId],
  );
  await rows(
    `insert into public.vault_sync_operations (user_id, operation_id, collection, record_id, revision)
     values ($1, 'synthetic-op-1', 'journal', 'entry-1', 1)`,
    [targetId],
  );
  const vaultBefore = await one<any>(
    `select
       (select count(*) from public.vault_records where user_id = $1)::text as records,
       (select count(*) from public.vault_key_wraps where user_id = $1)::text as wraps,
       (select count(*) from public.vault_devices where user_id = $1)::text as devices,
       (select count(*) from public.vault_sync_operations where user_id = $1)::text as operations`,
    [targetId],
  );
  check(
    "the target has encrypted rows, a wrap, a revoked device and a ledger entry",
    vaultBefore.records === "1" && vaultBefore.wraps === "1"
      && vaultBefore.devices === "1" && vaultBefore.operations === "1",
    vaultBefore,
  );

  // One row in every other user-owned table, so each cascade is proven against
  // a real row rather than an empty table.
  await asRoot();
  // The profile trigger already created a wallet and a subscription, so these
  // are made identifiable rather than inserted twice.
  await rows("update public.wallets set balance = 10, allocated = 10 where user_id = $1", [targetId]);
  await rows(
    "update public.subscriptions set revenuecat_customer_id = 'synthetic-customer-1' where user_id = $1",
    [targetId],
  );
  await rows(
    `insert into public.credit_requests (user_id, request_id, action, credits, status, plan)
     values ($1, 'synthetic_req_0001', 'simple_message', 1, 'pending', 'free')`,
    [targetId],
  );
  await rows(
    `insert into public.credit_transactions
       (user_id, request_id, kind, credits_delta, balance_after, idempotency_key)
     values ($1, 'synthetic_req_0001', 'reserve', -1, 9, 'synthetic-key-1')`,
    [targetId],
  );
  await rows(
    `insert into public.billing_customer_aliases (alias, user_id, source)
     values ('synthetic-alias-1', $1, 'revenuecat')`,
    [targetId],
  );
  await rows(
    `insert into public.revenuecat_events (event_id, type, matched_user_id, matched)
     values ('synthetic-event-1', 'INITIAL_PURCHASE', $1, true)`,
    [targetId],
  );
  await rows(
    `insert into public.ai_usage_events
       (user_id, request_id, provider, model, action, plan)
     values ($1, 'synthetic_use_0001', 'synthetic', 'synthetic-model', 'simple_message', 'free')`,
    [targetId],
  );
  await rows(
    `insert into public.ai_usage_daily (day, user_id, provider, model, action, plan)
     values (current_date, $1, 'synthetic', 'synthetic-model', 'simple_message', 'free')`,
    [targetId],
  );
  await rows(
    `insert into public.ai_spend_reservations (user_id, request_id, day_key, month_key)
     values ($1, 'synthetic_spend_0001', to_char(now(), 'YYYY-MM-DD'), to_char(now(), 'YYYY-MM'))`,
    [targetId],
  );
  await rows(
    `insert into public.ai_spend_rejections (user_id, request_id, reason, day_key, month_key)
     values ($1, 'synthetic_reject_0001', 'synthetic', to_char(now(), 'YYYY-MM-DD'), to_char(now(), 'YYYY-MM'))`,
    [targetId],
  );
  await rows(
    `insert into public.legacy_credit_imports
       (source_key, user_id, source_balance, imported_balance, source_allocated, source_plan, source_checksum)
     values ('0123456789abcdef', $1, 10, 10, 10, 'free', 'synthetic-checksum-0123456789')`,
    [targetId],
  );
  await rows(
    `insert into public.ai_settings (id, updated_by) values (1, $1)
     on conflict (id) do update set updated_by = excluded.updated_by`,
    [targetId],
  );
  // Counters are keyed by the id as text, with no foreign key: a pure cascade
  // leaves them, which is why the app server erases them explicitly.
  await rows(
    `insert into public.ai_spend_counters (period_type, period_key, scope, scope_id)
     values ('day', to_char(now(), 'YYYY-MM-DD'), 'user', $1::text)`,
    [targetId],
  );
  await rows(
    `insert into public.ai_safety_daily (day, scope, scope_id)
     values (current_date, 'user', $1::text)`,
    [targetId],
  );

  const userTables = await one<Record<string, string>>(
    `select
       (select count(*) from public.wallets where user_id = $1)::text as wallets,
       (select count(*) from public.credit_requests where user_id = $1)::text as credit_requests,
       (select count(*) from public.credit_transactions where user_id = $1)::text as credit_transactions,
       (select count(*) from public.subscriptions where user_id = $1)::text as subscriptions,
       (select count(*) from public.billing_customer_aliases where user_id = $1)::text as billing_aliases,
       (select count(*) from public.revenuecat_events where matched_user_id = $1)::text as revenuecat_events,
       (select count(*) from public.ai_usage_events where user_id = $1)::text as ai_usage_events,
       (select count(*) from public.ai_usage_daily where user_id = $1)::text as ai_usage_daily,
       (select count(*) from public.ai_spend_reservations where user_id = $1)::text as spend_reservations,
       (select count(*) from public.ai_spend_rejections where user_id = $1)::text as spend_rejections,
       (select count(*) from public.legacy_credit_imports where user_id = $1)::text as legacy_imports,
       (select count(*) from public.ai_settings where updated_by = $1)::text as ai_settings`,
    [targetId],
  );
  check(
    "every user-owned table has a row for the target",
    Object.values(userTables).every((count) => count === "1"),
    userTables,
  );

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

  const syncRowsLeft = await one<any>(
    `select
       (select count(*) from public.vault_records where user_id = $1)::text as records,
       (select count(*) from public.vault_key_wraps where user_id = $1)::text as wraps,
       (select count(*) from public.vault_devices where user_id = $1)::text as devices,
       (select count(*) from public.vault_sync_operations where user_id = $1)::text as operations`,
    [targetId],
  );
  check(
    "vault records, keys, revoked devices and the sync ledger are erased",
    syncRowsLeft.records === "0" && syncRowsLeft.wraps === "0"
      && syncRowsLeft.devices === "0" && syncRowsLeft.operations === "0",
    syncRowsLeft,
  );

  const userRowsLeft = await one<Record<string, string>>(
    `select
       (select count(*) from public.wallets where user_id = $1)::text as wallets,
       (select count(*) from public.credit_requests where user_id = $1)::text as credit_requests,
       (select count(*) from public.credit_transactions where user_id = $1)::text as credit_transactions,
       (select count(*) from public.subscriptions where user_id = $1)::text as subscriptions,
       (select count(*) from public.billing_customer_aliases where user_id = $1)::text as billing_aliases,
       (select count(*) from public.ai_usage_events where user_id = $1)::text as ai_usage_events,
       (select count(*) from public.ai_usage_daily where user_id = $1)::text as ai_usage_daily,
       (select count(*) from public.ai_spend_reservations where user_id = $1)::text as spend_reservations,
       (select count(*) from public.ai_spend_rejections where user_id = $1)::text as spend_rejections,
       (select count(*) from public.legacy_credit_imports where user_id = $1)::text as legacy_imports`,
    [targetId],
  );
  check(
    "wallets, credits, subscriptions, billing aliases, usage and imports are erased",
    Object.values(userRowsLeft).every((count) => count === "0"),
    userRowsLeft,
  );

  const retained = await one<any>(
    `select
       (select matched_user_id from public.revenuecat_events where event_id = 'synthetic-event-1') as matched_user_id,
       (select matched from public.revenuecat_events where event_id = 'synthetic-event-1') as matched,
       (select count(*) from public.ai_settings)::text as settings_rows,
       (select updated_by from public.ai_settings limit 1) as updated_by`,
  );
  check(
    "payment-provider history is kept but its account reference is nulled",
    retained.matched_user_id === null && retained.matched === true,
    retained,
  );
  check(
    "the global settings row is kept and its editor reference is nulled",
    retained.settings_rows === "1" && retained.updated_by === null,
    retained,
  );

  const countersLeft = await one<Record<string, string>>(
    `select
       (select count(*) from public.ai_spend_counters where scope = 'user' and scope_id = $1::text)::text as spend,
       (select count(*) from public.ai_safety_daily where scope = 'user' and scope_id = $1::text)::text as safety`,
    [targetId],
  );
  check(
    "a pure cascade leaves the user-keyed counters, which the server erases explicitly",
    countersLeft.spend === "1" && countersLeft.safety === "1",
    countersLeft,
  );
  await asRoot();
  await rows("delete from public.ai_spend_counters where scope = 'user' and scope_id = $1::text", [targetId]);
  await rows("delete from public.ai_safety_daily where scope = 'user' and scope_id = $1::text", [targetId]);
  const countersAfter = await one<Record<string, string>>(
    `select
       (select count(*) from public.ai_spend_counters where scope_id = $1::text)::text as spend,
       (select count(*) from public.ai_safety_daily where scope_id = $1::text)::text as safety`,
    [targetId],
  );
  check(
    "the explicit counter cleanup removes the account identifier",
    countersAfter.spend === "0" && countersAfter.safety === "0",
    countersAfter,
  );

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

  // ------------------------------- an interrupted cascade is not partial

  const atomicId = await createUser("delete-atomic");
  await asRoot();
  await exec(`
    create or replace function public.simulate_cleanup_failure()
    returns trigger language plpgsql as $$
    begin
      raise exception 'simulated cleanup failure';
    end;
    $$;
    create trigger profiles_simulated_failure
      before delete on public.profiles
      for each row execute function public.simulate_cleanup_failure();
  `);
  let interrupted = "";
  try {
    await rows("delete from auth.users where id = $1", [atomicId]);
  } catch (error) {
    interrupted = String((error as Error).message || error);
  }
  const authSurvivor = await one<{ count: string }>(
    "select count(*)::text as count from auth.users where id = $1",
    [atomicId],
  );
  const profileSurvivor = await one<{ count: string }>(
    "select count(*)::text as count from public.profiles where id = $1",
    [atomicId],
  );
  check("a failing cleanup aborts the whole deletion", /simulated cleanup failure/.test(interrupted), interrupted);
  check(
    "an interrupted deletion leaves the identity and its rows together",
    authSurvivor.count === "1" && profileSurvivor.count === "1",
    { authSurvivor: authSurvivor.count, profileSurvivor: profileSurvivor.count },
  );

  await asRoot();
  await exec(`
    drop trigger if exists profiles_simulated_failure on public.profiles;
    drop function if exists public.simulate_cleanup_failure();
  `);
  const retried = await rows("delete from auth.users where id = $1 returning id", [atomicId]);
  const atomicLeft = await one<{ count: string }>(
    "select count(*)::text as count from public.profiles where id = $1",
    [atomicId],
  );
  check(
    "the deletion can be retried once the failure is gone",
    retried.length === 1 && atomicLeft.count === "0",
    { retried: retried.length, profiles: atomicLeft.count },
  );

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) process.exitCode = 1;
} catch (error) {
  console.error("FATAL", error);
  process.exitCode = 1;
} finally {
  await db.close();
}
