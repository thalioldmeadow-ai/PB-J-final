/**
 * PostgreSQL RLS catalog audit.
 *
 * Connects with a read-only Postgres session and compares the live catalog
 * against the intended design recorded in supabase/migrations:
 *
 *   - pg_class.relrowsecurity for every public table
 *   - pg_policies: names, commands, roles, USING/WITH CHECK expressions
 *   - information_schema table privileges for anon / authenticated
 *   - routine privileges for the financial and admin RPCs
 *
 * Connection preference:
 *   1. SUPABASE_DB_URL
 *   2. the project's session pooler, built from SUPABASE_URL + SUPABASE_DB_PASSWORD
 *      (the pooler region is not stored in the app environment, so each known
 *      regional pooler host is tried until the project answers)
 *
 * Every session sets default_transaction_read_only=on, so this script cannot
 * write even if a statement is malformed. No credential or connection string is
 * ever printed.
 *
 * Run: npm run security:rls-catalog
 */

import fs from "node:fs";
import path from "node:path";

try {
  if (typeof process.loadEnvFile === "function") {
    process.loadEnvFile(path.resolve(process.cwd(), ".env"));
  }
} catch {
  // A host may inject variables directly.
}

const { default: pg } = await import("pg");

const MIGRATIONS_DIR = path.join(process.cwd(), "supabase", "migrations");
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

interface Result {
  area: string;
  verdict: "PASS" | "FAIL" | "BLOCKED" | "NOT TESTED";
  evidence: string;
}

const results: Result[] = [];
const record = (area: string, verdict: Result["verdict"], evidence: string) =>
  results.push({ area, verdict, evidence });

// ---------------------------------------------------------------- intent

const migrationFiles = fs.existsSync(MIGRATIONS_DIR)
  ? fs.readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith(".sql")).sort()
  : [];

const migrationSql = migrationFiles
  .map((name) => fs.readFileSync(path.join(MIGRATIONS_DIR, name), "utf8"))
  .join("\n");

const expectedRlsTables = new Set<string>();
for (const match of migrationSql.matchAll(
  /alter\s+table\s+(?:if\s+exists\s+)?public\.(\w+)\s+enable\s+row\s+level\s+security/gi,
)) {
  expectedRlsTables.add(match[1]);
}

const expectedPolicies = new Map<string, string>();
for (const match of migrationSql.matchAll(
  /create\s+policy\s+(?:if\s+not\s+exists\s+)?"?(\w+)"?\s+on\s+public\.(\w+)/gi,
)) {
  expectedPolicies.set(match[1], match[2]);
}

const migrationTables = new Set<string>();
for (const match of migrationSql.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?public\.(\w+)/gi)) {
  migrationTables.add(match[1]);
}

const SENSITIVE_ROUTINES = [
  "reserve_credits",
  "settle_credits",
  "refund_credits",
  "admin_adjust_credits",
  "admin_credit_management",
  "admin_credit_adjustment",
  "admin_reconcile_credit_request",
  "import_legacy_wallet",
  "record_admin_audit",
  "is_admin_for",
  "replace_recovery_codes",
  "consume_recovery_code",
];

// ---------------------------------------------------------- connection

const connect = async () => {
  if (DB_URL) {
    const client = new pg.Client({
      connectionString: DB_URL,
      ssl: { rejectUnauthorized: false },
      connectionTimeoutMillis: 8000,
      options: "-c default_transaction_read_only=on",
    });
    await client.connect();
    return { client, via: "SUPABASE_DB_URL" };
  }
  if (!DB_PASSWORD || !PROJECT_REF) return null;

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
    });
    try {
      await client.connect();
      return { client, via: `session pooler ${host}` };
    } catch (error) {
      failures.push(`${host}: ${String((error as Error).message || "").split("\n")[0].slice(0, 80)}`);
      await client.end().catch(() => undefined);
    }
  }
  return { client: null, via: "", failures };
};

const connection = await connect();

console.log("PostgreSQL RLS catalog audit");
console.log("============================");
console.log(`Project: ${PROJECT_REF || "not configured"}`);
console.log(`Migrations parsed: ${migrationFiles.length} file(s)`);
console.log(
  `Database URL: ${DB_URL ? "SUPABASE_DB_URL present" : DB_PASSWORD ? "absent (using session pooler with the configured DB password)" : "absent"}`,
);
console.log("");

if (!connection || !connection.client) {
  const attempts = (connection as any)?.failures as string[] | undefined;
  record(
    "Catalog access",
    "BLOCKED",
    DB_URL
      ? "SUPABASE_DB_URL is set but the connection failed."
      : !DB_PASSWORD
        ? "Neither SUPABASE_DB_URL nor SUPABASE_DB_PASSWORD is configured."
        : `no regional session pooler accepted the project (${attempts?.length || 0} host(s) tried)`,
  );
  console.log("BLOCKED: no read-only database session could be established.");
  if (attempts?.length) {
    console.log("First failures (hosts only, no credentials):");
    for (const failure of attempts.slice(0, 4)) console.log(`  ${failure}`);
  }
  console.log("");
  console.log("To close this gap, add ONE of the following to .env (never commit it):");
  console.log("");
  console.log("  A. Session pooler URL (recommended for a read-only audit):");
  console.log("     Supabase dashboard -> Project Settings -> Database -> Connection string -> Session pooler");
  console.log("     SUPABASE_DB_URL=\"postgresql://postgres.<project-ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres\"");
  console.log("");
  console.log("  B. A dedicated read-only role (create it once in the SQL editor):");
  console.log("     create role rls_auditor login password '<strong-password>' nosuperuser nocreatedb nocreaterole noinherit;");
  console.log("     grant connect on database postgres to rls_auditor;");
  console.log("     grant usage on schema public to rls_auditor;");
  console.log("     grant select on all tables in schema public to rls_auditor;");
  console.log("     alter role rls_auditor set default_transaction_read_only = on;");
  console.log("     -- then: SUPABASE_DB_URL=\"postgresql://rls_auditor:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres\"");
  console.log("");
  console.log("Then run: npm run security:rls-catalog");
  process.exit(3);
}

const db = connection.client;
// Supavisor can drop startup `options`, so pin read-only on the transaction too.
await db.query("begin transaction read only");
console.log(`Connected read-only via ${connection.via}.`);
console.log("");
record("Catalog access", "PASS", `read-only session established via ${connection.via}`);

const query = async <T extends Record<string, any> = Record<string, any>>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> => {
  const response = await db.query(sql, params as any[]);
  return response.rows as T[];
};

try {
  const readOnlyCheck = await query("show transaction_read_only");
  const readOnly = String(readOnlyCheck[0]?.transaction_read_only || "") === "on";
  record(
    "Session is read-only",
    readOnly ? "PASS" : "FAIL",
    `transaction_read_only=${readOnlyCheck[0]?.transaction_read_only}`,
  );

  const tableRows = await query<{
    table_name: string;
    rls_enabled: boolean;
    rls_forced: boolean;
  }>(`
    select c.relname as table_name,
           c.relrowsecurity as rls_enabled,
           c.relforcerowsecurity as rls_forced
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p')
    order by c.relname
  `);

  const policyRows = await query<{
    tablename: string;
    policyname: string;
    cmd: string;
    roles: string[];
    qual: string | null;
    with_check: string | null;
  }>(`
    select tablename, policyname, cmd, roles::text[] as roles, qual, with_check
    from pg_policies
    where schemaname = 'public'
    order by tablename, policyname
  `);

  const grantRows = await query<{
    table_name: string;
    grantee: string;
    privileges: string;
  }>(`
    select table_name, grantee,
           string_agg(distinct privilege_type, ',' order by privilege_type) as privileges
    from information_schema.role_table_grants
    where table_schema = 'public' and grantee in ('anon', 'authenticated', 'service_role')
    group by table_name, grantee
    order by table_name, grantee
  `);

  const routineRows = await query<{
    routine_name: string;
    grantee: string;
    privilege_type: string;
  }>(`
    select routine_name, grantee, privilege_type
    from information_schema.routine_privileges
    where routine_schema = 'public' and grantee in ('anon', 'authenticated', 'PUBLIC')
    order by routine_name, grantee
  `);

  // ------------------------------------------------------------ RLS status
  const rlsOff = tableRows.filter((row) => !row.rls_enabled);
  const expectedMissing = [...expectedRlsTables].filter(
    (table) => !tableRows.some((row) => row.table_name === table && row.rls_enabled),
  );
  const unexpectedTable = tableRows.filter((row) => !migrationTables.has(row.table_name));

  record(
    "RLS enabled on every public table",
    rlsOff.length === 0 && expectedMissing.length === 0 ? "PASS" : "FAIL",
    rlsOff.length === 0
      ? `${tableRows.length} public table(s) all have relrowsecurity=true; ${expectedRlsTables.size} enable statements found in migrations; tables outside the migrations=${unexpectedTable.length}`
      : `relrowsecurity=false on: ${rlsOff.map((row) => row.table_name).join(", ")}`,
  );
  if (expectedMissing.length > 0) {
    record(
      "Migrations' enable statements are applied",
      "FAIL",
      `expected RLS but not enabled: ${expectedMissing.join(", ")}`,
    );
  }

  // ------------------------------------------------------------- policies
  const actualPolicyNames = new Set(policyRows.map((row) => row.policyname));
  const missingPolicies = [...expectedPolicies.keys()].filter((name) => !actualPolicyNames.has(name));
  const extraPolicies = policyRows.filter((row) => !expectedPolicies.has(row.policyname));
  const ownerPolicies = policyRows.filter(
    (row) => expectedPolicies.has(row.policyname) && /_own$|^vault_records_/.test(row.policyname),
  );
  const ownerPoliciesUseUid = ownerPolicies.filter((row) =>
    /auth\.uid\(\)/.test(`${row.qual || ""} ${row.with_check || ""}`),
  );

  record(
    "Policies match the intended design",
    missingPolicies.length === 0 && extraPolicies.length === 0 ? "PASS" : "FAIL",
    missingPolicies.length === 0 && extraPolicies.length === 0
      ? `${policyRows.length} policies present, exactly the ${expectedPolicies.size} declared in migrations`
      : `missing: ${missingPolicies.join(", ") || "none"}; undeclared: ${extraPolicies.map((row) => `${row.policyname}(${row.tablename})`).join(", ") || "none"}`,
  );

  record(
    "Owner policies bind to auth.uid()",
    ownerPolicies.length > 0 && ownerPoliciesUseUid.length === ownerPolicies.length ? "PASS" : "FAIL",
    `${ownerPoliciesUseUid.length}/${ownerPolicies.length} own-row policies reference auth.uid(): ${ownerPolicies.map((row) => row.policyname).join(", ")}`,
  );

  const writePolicies = policyRows.filter((row) => row.cmd !== "SELECT");
  record(
    "Write policies are limited to own rows",
    writePolicies.every(
      (row) =>
        /auth\.uid\(\)/.test(`${row.qual || ""} ${row.with_check || ""}`) &&
        (!row.with_check || /auth\.uid\(\)/.test(row.with_check)),
    )
      ? "PASS"
      : "FAIL",
    writePolicies.length === 0
      ? "no non-SELECT policies exist"
      : writePolicies
          .map((row) => `${row.policyname}[${row.cmd}] check=${row.with_check ? "present" : "none"}`)
          .join("; "),
  );

  // --------------------------------------------------------------- grants
  const anonGrants = grantRows.filter((row) => row.grantee === "anon");
  record(
    "Anonymous role has no table privileges",
    anonGrants.length === 0 ? "PASS" : "FAIL",
    anonGrants.length === 0
      ? "information_schema shows no anon grants on public tables"
      : `anon holds: ${anonGrants.map((row) => `${row.table_name}(${row.privileges})`).join(", ")}`,
  );

  const authGrants = grantRows.filter((row) => row.grantee === "authenticated");
  // Tables the signed-in user is meant to write through PostgREST, each guarded
  // by an own-row policy: the profile row and the end-to-end-encrypted vault.
  // Migration 13 grants vault_key_wraps/vault_devices full row writes and the
  // sync ledger select + insert; migration 14 keeps the ledger append-only.
  const userWritableTables = [
    "profiles",
    "vault_records",
    "vault_key_wraps",
    "vault_devices",
    "vault_sync_operations",
  ];
  // Row writes only. TRUNCATE/REFERENCES/TRIGGER are audited separately below.
  const financialWrites = authGrants.filter(
    (row) => /\b(INSERT|UPDATE|DELETE)\b/.test(row.privileges) && !userWritableTables.includes(row.table_name),
  );
  record(
    "Authenticated role cannot write financial tables",
    financialWrites.length === 0 ? "PASS" : "FAIL",
    financialWrites.length === 0
      ? `no INSERT/UPDATE/DELETE table grant on financial tables; row writes are limited to ${authGrants
          .filter((row) => /\b(INSERT|UPDATE|DELETE)\b/.test(row.privileges))
          .map((row) => `${row.table_name}(${row.privileges})`)
          .join(", ") || "none"}`
      : financialWrites.map((row) => `${row.table_name}(${row.privileges})`).join(", "),
  );

  // TRUNCATE ignores RLS. PostgREST exposes no TRUNCATE verb, so this is not an
  // HTTP-reachable path, but the privilege is unnecessary and should be revoked.
  const truncateGrants = authGrants.filter((row) => /\bTRUNCATE\b/.test(row.privileges));
  record(
    "Authenticated role holds no TRUNCATE privilege",
    truncateGrants.length === 0 ? "PASS" : "FAIL",
    truncateGrants.length === 0
      ? "no TRUNCATE grant for authenticated"
      : `${truncateGrants.length} table(s) grant TRUNCATE to authenticated: ${truncateGrants
          .map((row) => row.table_name)
          .join(", ")}. Not reachable through PostgREST (no TRUNCATE verb), but RLS does not apply to TRUNCATE; revoke it.`,
  );

  const readableOwn = ["profiles", "wallets", "subscriptions", "credit_requests", "credit_transactions"];
  const missingRead = readableOwn.filter(
    (table) => !authGrants.some((row) => row.table_name === table && /SELECT/i.test(row.privileges)),
  );
  record(
    "Signed-in users retain their own-row read grants",
    missingRead.length === 0 ? "PASS" : "FAIL",
    missingRead.length === 0
      ? `SELECT granted on ${readableOwn.join(", ")} (rows still filtered by policy)`
      : `missing SELECT: ${missingRead.join(", ")}`,
  );

  // -------------------------------------------------------------- routines
  const exposedSensitive = routineRows.filter(
    (row) =>
      SENSITIVE_ROUTINES.includes(row.routine_name) &&
      (row.grantee === "authenticated" || row.grantee === "anon" || row.grantee === "PUBLIC"),
  );
  record(
    "Sensitive routines are service-role only",
    exposedSensitive.length === 0 ? "PASS" : "FAIL",
    exposedSensitive.length === 0
      ? `${SENSITIVE_ROUTINES.length} financial/admin functions are not executable by anon, authenticated or PUBLIC`
      : exposedSensitive.map((row) => `${row.routine_name}->${row.grantee}`).join(", "),
  );

  const isAdminExposed = routineRows.filter(
    (row) => row.routine_name === "is_admin" && row.grantee === "authenticated",
  );
  record(
    "is_admin() remains callable by signed-in users",
    isAdminExposed.length > 0 ? "PASS" : "FAIL",
    isAdminExposed.length > 0
      ? "authenticated has EXECUTE on is_admin() (SECURITY DEFINER, reads admin_users only)"
      : "authenticated cannot execute is_admin(); the app's own admin check relies on it",
  );

  // Supabase's platform default ACL grants EXECUTE to anon and authenticated on
  // every new function. Revoking PUBLIC does not remove those direct grants, so
  // this catches a function that inherited them.
  const anonExecutable = await query<{ signature: string }>(`
    select p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as signature
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and has_function_privilege('anon', p.oid, 'EXECUTE')
    order by signature
  `);
  record(
    "No public function is executable by anon",
    anonExecutable.length === 0 ? "PASS" : "FAIL",
    anonExecutable.length === 0
      ? "no anon-executable function in schema public"
      : `anon can execute: ${anonExecutable.map((row) => row.signature).join(", ")}`,
  );

  const authenticatedExecutable = await query<{ routine_name: string }>(`
    select distinct p.proname as routine_name
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and has_function_privilege('authenticated', p.oid, 'EXECUTE')
    order by routine_name
  `);
  const unexpectedAuthenticated = authenticatedExecutable.filter((row) => row.routine_name !== "is_admin");
  record(
    "Only is_admin() is executable by authenticated",
    unexpectedAuthenticated.length === 0 ? "PASS" : "FAIL",
    unexpectedAuthenticated.length === 0
      ? "authenticated can execute exactly is_admin()"
      : `additional functions: ${unexpectedAuthenticated.map((row) => row.routine_name).join(", ")}`,
  );

  // Default ACLs decide what future objects inherit.
  const defaultAclRows = await query<{
    owner: string;
    objtype: string;
    grantee: string;
    privileges: string;
  }>(`
    select d.defaclrole::regrole::text as owner,
           d.defaclobjtype as objtype,
           coalesce(r.rolname, 'PUBLIC') as grantee,
           string_agg(a.privilege_type, ',' order by a.privilege_type) as privileges
    from pg_default_acl d
    join pg_namespace n on n.oid = d.defaclnamespace
    cross join lateral aclexplode(d.defaclacl) a
    left join pg_roles r on r.oid = a.grantee
    where n.nspname = 'public'
    group by 1, 2, 3
    order by 1, 2, 3
  `);
  const ownDefaults = defaultAclRows.filter((row) => row.owner === "postgres");
  const foreignDefaults = defaultAclRows.filter((row) => row.owner !== "postgres");
  const apiRoles = ["anon", "authenticated"];

  const functionDefaultLeaks = ownDefaults.filter(
    (row) => row.objtype === "f" && apiRoles.includes(row.grantee),
  );
  record(
    "Future functions do not default to anon/authenticated EXECUTE",
    functionDefaultLeaks.length === 0 ? "PASS" : "FAIL",
    functionDefaultLeaks.length === 0
      ? "the postgres function default ACL has no anon or authenticated entry"
      : functionDefaultLeaks.map((row) => `${row.grantee}=${row.privileges}`).join(", "),
  );

  const sequenceDefaultLeaks = ownDefaults.filter(
    (row) => row.objtype === "S" && apiRoles.includes(row.grantee),
  );
  record(
    "Future sequences do not default to anon/authenticated privileges",
    sequenceDefaultLeaks.length === 0 ? "PASS" : "FAIL",
    sequenceDefaultLeaks.length === 0
      ? "the postgres sequence default ACL has no anon or authenticated entry"
      : sequenceDefaultLeaks.map((row) => `${row.grantee}=${row.privileges}`).join(", "),
  );

  const tableDefaultLeaks = ownDefaults.filter(
    (row) =>
      row.objtype === "r" &&
      (row.grantee === "anon" ||
        (row.grantee === "authenticated" && /\b(INSERT|UPDATE|DELETE)\b/.test(row.privileges))),
  );
  record(
    "Future tables do not default to anon access or authenticated writes",
    tableDefaultLeaks.length === 0 ? "PASS" : "FAIL",
    tableDefaultLeaks.length === 0
      ? "the postgres table default ACL grants anon nothing and authenticated no row writes"
      : tableDefaultLeaks.map((row) => `${row.grantee}=${row.privileges}`).join(", "),
  );

  // The platform default ACL only matters for objects created by its owner. Prove
  // that no public object is owned by another role, so the latent default cannot
  // currently apply to anything the API can reach.
  const foreignOwned = await query<{ kind: string; name: string; owner: string }>(`
    select case c.relkind when 'r' then 'table' when 'p' then 'table'
                when 'v' then 'view' when 'm' then 'view' when 'S' then 'sequence'
                else 'relation' end as kind,
           c.relname as name,
           pg_get_userbyid(c.relowner) as owner
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and pg_get_userbyid(c.relowner) <> 'postgres'
    union all
    select 'function', p.proname, pg_get_userbyid(p.proowner)
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and pg_get_userbyid(p.proowner) <> 'postgres'
    order by 1, 2
  `);
  record(
    "No public object is owned by a platform role",
    foreignOwned.length === 0 ? "PASS" : "FAIL",
    foreignOwned.length === 0
      ? "every table, sequence and function in schema public is owned by postgres, so no object inherits another role's default ACL"
      : `${foreignOwned
          .map((row) => `${row.kind} ${row.name} owned by ${row.owner}`)
          .join(", ")}. That object inherits the platform default ACL; move its DDL into a migration run as postgres or ask Supabase support to revoke the platform default.`,
  );

  if (foreignDefaults.some((row) => row.objtype === "f" && apiRoles.includes(row.grantee))) {
    record(
      "Platform-owned default ACLs are outside the migration role's control",
      "BLOCKED",
      `another role owns public default ACLs that still grant function EXECUTE: ${foreignDefaults
        .filter((row) => row.objtype === "f" && apiRoles.includes(row.grantee))
        .map((row) => `${row.owner}:${row.grantee}`)
        .join(", ")}. ${
        foreignOwned.length === 0
          ? "Latent only: no public object is owned by that role, so nothing inherits it today."
          : "Objects owned by that role already inherit it; see the ownership check above."
      } Keep public DDL in migrations.`,
    );
  }

  // --------------------------------------------------------------- output
  const policiesByTable = new Map<string, string[]>();
  for (const row of policyRows) {
    const list = policiesByTable.get(row.tablename) || [];
    list.push(`${row.policyname}:${row.cmd}:${row.roles.join("/")}`);
    policiesByTable.set(row.tablename, list);
  }
  const grantsByTable = new Map<string, string>();
  for (const row of grantRows) {
    grantsByTable.set(row.table_name, `${grantsByTable.get(row.table_name) || ""}${row.grantee}=${row.privileges}; `);
  }

  console.log("");
  console.log("| Table | RLS | Forced | Policies | anon grants | authenticated grants | Result |");
  console.log("|---|---|---|---|---|---|---|");
  for (const row of tableRows) {
    const policies = policiesByTable.get(row.table_name) || [];
    const grants = grantsByTable.get(row.table_name) || "none";
    const anon = grantRows.find((entry) => entry.table_name === row.table_name && entry.grantee === "anon");
    const ok = row.rls_enabled && !anon;
    console.log(
      `| ${row.table_name} | ${row.rls_enabled ? "enabled" : "DISABLED"} | ${row.rls_forced ? "yes" : "no"} | ${
        policies.length ? policies.join("<br>") : "none"
      } | ${anon ? anon.privileges : "none"} | ${grants} | ${ok ? "PASS" : "FAIL"} |`,
    );
  }

  console.log("");
  console.log("| Check | Result | Evidence |");
  console.log("|---|---|---|");
  for (const result of results) {
    console.log(`| ${result.area} | ${result.verdict} | ${result.evidence.replace(/\|/g, "/")} |`);
  }

  if (extraPolicies.length > 0) {
    console.log("");
    console.log("Undeclared policies (present in the database, absent from migrations):");
    for (const row of extraPolicies) console.log(`  ${row.policyname} on ${row.tablename} [${row.cmd}] ${row.qual || ""}`);
  }

  const failed = results.filter((result) => result.verdict === "FAIL").length;
  console.log("");
  console.log(
    `Tables inspected: ${tableRows.length}; policies: ${policyRows.length}; checks failed: ${failed}; read-only session: confirmed.`,
  );
  process.exitCode = failed > 0 ? 1 : 0;
} finally {
  await db.query("rollback").catch(() => undefined);
  await db.end().catch(() => undefined);
}
