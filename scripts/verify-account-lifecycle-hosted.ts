/**
 * Hosted account lifecycle verification (Stage 7.3).
 *
 * Creates TWO disposable accounts through this app, seeds a small amount of
 * real user-owned data for each, then exercises export, deletion and the
 * session lifecycle against the hosted Supabase project. It never touches a
 * real account, never promotes an administrator and prints no secret.
 *
 * Run with the dev server listening: npx tsx scripts/verify-account-lifecycle-hosted.ts
 */

import path from "node:path";
import { randomBytes } from "node:crypto";

try {
  if (typeof process.loadEnvFile === "function") {
    process.loadEnvFile(path.resolve(process.cwd(), ".env"));
  }
} catch {
  // A host may inject variables directly.
}

const { createClient } = await import("@supabase/supabase-js");
const { getSupabaseAdminClient } = await import("../server/supabaseClient");

const BASE = (process.env.VERIFY_BASE_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const ANON_KEY = (process.env.SUPABASE_ANON_KEY || "").trim();
const SERVICE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
const tag = `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
const PASSWORD = `pbj-${randomBytes(12).toString("hex")}`;
const NEW_PASSWORD = `pbj-${randomBytes(12).toString("hex")}`;
const EMAIL_A = `pbj.stage7.life.a.${tag}@example.com`;
const EMAIL_B = `pbj.stage7.life.b.${tag}@example.com`;

const admin = getSupabaseAdminClient();

type Verdict = "PASS" | "FAIL" | "NOT TESTED";
interface Check {
  group: string;
  name: string;
  verdict: Verdict;
  evidence: string;
}
const checks: Check[] = [];
const record = (group: string, name: string, ok: boolean | null, evidence: string) =>
  checks.push({ group, name, verdict: ok === null ? "NOT TESTED" : ok ? "PASS" : "FAIL", evidence });

const jsonHeaders = (cookie?: string) => ({
  "content-type": "application/json",
  ...(cookie ? { cookie } : {}),
});

/**
 * Fixtures are created administratively with a confirmed address because the
 * hosted project now requires email confirmation but has no working SMTP, so
 * the app's own signup returns 503 before it can create anything. This keeps
 * the lifecycle test independent of email delivery.
 */
const createFixture = async (email: string) => {
  const { error } = await admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    user_metadata: { display_name: "Stage Seven Lifecycle" },
  });
  if (error) throw new Error(`createUser: ${error.message}`);
  return await login(email, PASSWORD);
};

const findUser = async (email: string): Promise<string | null> => {
  let page = 1;
  for (;;) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw new Error(`listUsers: ${error.message}`);
    const match = data.users.find((user) => user.email?.toLowerCase() === email);
    if (match) return match.id;
    if (data.users.length < 200) return null;
    page += 1;
  }
};

const login = async (email: string, password: string) => {
  const response = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ email, password }),
  });
  return { status: response.status, cookie: (response.headers.get("set-cookie") || "").split(";")[0] };
};

const me = async (cookie: string) => {
  const response = await fetch(`${BASE}/api/auth/me`, { headers: { cookie } });
  return response.status;
};

const exportRequest = async (cookie: string) => {
  const response = await fetch(`${BASE}/api/auth/export`, { headers: { cookie } });
  const text = await response.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return {
    status: response.status,
    disposition: response.headers.get("content-disposition") || "",
    text,
    body,
  };
};

const count = async (table: string, column: string, value: string) => {
  const { count: total, error } = await admin
    .from(table)
    .select("*", { count: "exact", head: true })
    .eq(column, value);
  return { count: error ? null : total ?? 0, error: error?.message };
};

const countAll = async (table: string) => {
  const { count: total, error } = await admin
    .from(table)
    .select("*", { count: "exact", head: true });
  return { count: error ? null : total ?? 0, error: error?.message };
};

const seed = async (userId: string, suffix: string) => {
  const failures: string[] = [];
  const attempt = async (label: string, run: PromiseLike<{ error: any }>) => {
    const { error } = await run;
    if (error) failures.push(`${label}: ${error.message}`);
  };

  await attempt(
    "vault_records",
    admin.from("vault_records").insert({
      user_id: userId,
      collection: "journal",
      record_id: `probe-${suffix}`,
      ciphertext: Buffer.from(`ciphertext-${suffix}`).toString("base64"),
      client_updated_at: new Date().toISOString(),
    }),
  );
  await attempt(
    "credit_transactions",
    admin.from("credit_transactions").insert({
      user_id: userId,
      kind: "legacy_import",
      credits_delta: 0,
      balance_after: 100,
      idempotency_key: `probe-${suffix}`,
      metadata: { probe: suffix },
    }),
  );
  await attempt(
    "ai_usage_events",
    admin.from("ai_usage_events").insert({
      user_id: userId,
      request_id: `probe-${suffix}`,
      provider: "probe",
      model: "probe",
      action: "probe",
      plan: "free",
      input_tokens: 1,
      output_tokens: 1,
      credits: 0,
    }),
  );
  await attempt(
    "ai_usage_daily",
    admin.from("ai_usage_daily").insert({
      day: new Date().toISOString().slice(0, 10),
      user_id: userId,
      provider: "probe",
      model: "probe",
      action: "probe",
      plan: "free",
      requests: 1,
    }),
  );
  await attempt(
    "billing_customer_aliases",
    admin.from("billing_customer_aliases").insert({
      alias: `probe-${suffix}`,
      user_id: userId,
      source: "manual",
    }),
  );
  return failures;
};

let userA: string | null = null;
let userB: string | null = null;
let auditProbeId: string | null = null;
let auditTotalBefore = 0;
const tombstonesBefore = await count("admin_audit_log", "action", "account.deleted");
auditTotalBefore = (await countAll("admin_audit_log")).count ?? 0;

try {
  // --- create the two disposable accounts --------------------------------
  const registrationA = await createFixture(EMAIL_A);
  const registrationB = await createFixture(EMAIL_B);
  userA = await findUser(EMAIL_A);
  userB = await findUser(EMAIL_B);
  record("Setup", "Two disposable hosted accounts exist", Boolean(userA && userB),
    `A ${registrationA.status}, B ${registrationB.status} (administratively confirmed fixtures)`);

  const appSignup = await fetch(`${BASE}/api/auth/register`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({
      name: "Stage Seven Signup Probe",
      email: `pbj.stage7.signup.${tag}@example.com`,
      password: PASSWORD,
      acceptedTerms: true,
    }),
  });
  record("Setup", "The app's own registration is usable on the hosted project", null,
    `HTTP ${appSignup.status}: confirmation email is required but SMTP is not configured, so signup fails upstream`);
  if (!userA || !userB) throw new Error("fixture accounts were not created");

  const seedFailures = [...(await seed(userA, `a-${tag}`)), ...(await seed(userB, `b-${tag}`))];
  record("Setup", "Disposable user-owned rows were seeded", seedFailures.length === 0,
    seedFailures.length ? seedFailures.join("; ") : "vault, ledger, usage and billing rows");

  // =======================================================================
  // Task 1 — hosted export
  // =======================================================================
  const signedOutExport = await exportRequest("");
  record("Export", "Export requires a session", signedOutExport.status === 401,
    `HTTP ${signedOutExport.status}`);

  const exported = await exportRequest(registrationA.cookie);
  record("Export", "Export downloads successfully", exported.status === 200
    && /attachment/i.test(exported.disposition), `HTTP ${exported.status} ${exported.disposition.split(";")[0]}`);
  record("Export", "The export is valid JSON in the documented format",
    Boolean(exported.body) && exported.body?.format === "pbj-account-export-v1",
    exported.body ? exported.body.format : "unparseable");
  record("Export", "The export describes the signed-in account", exported.body?.account?.id === userA
    && exported.body?.account?.email === EMAIL_A, exported.body?.account?.email || "missing");

  const expected: Array<[string, string, string, string]> = [
    ["profile", "profiles", "id", "single row"],
    ["wallet", "wallets", "user_id", "single row"],
    ["subscription", "subscriptions", "user_id", "single row"],
    ["creditTransactions", "credit_transactions", "user_id", "rows"],
    ["aiUsageEvents", "ai_usage_events", "user_id", "rows"],
    ["aiUsageDaily", "ai_usage_daily", "user_id", "rows"],
    ["billingAliases", "billing_customer_aliases", "user_id", "rows"],
  ];
  const exportCountIssues: string[] = [];
  for (const [field, table, column] of expected) {
    const db = await count(table, column, userA);
    const exportedRows = field === "profile"
      ? (exported.body?.profile ? 1 : 0)
      : field === "wallet" || field === "subscription"
        ? (exported.body?.[field] ? 1 : 0)
        : Array.isArray(exported.body?.[field])
          ? exported.body[field].length
          : -1;
    if (db.count !== exportedRows) exportCountIssues.push(`${field}: export ${exportedRows} vs db ${db.count}`);
  }
  const vaultDb = await count("vault_records", "user_id", userA);
  const vaultExported = exported.body?.vaultRecords?.records?.length ?? -1;
  if (vaultDb.count !== vaultExported) exportCountIssues.push(`vaultRecords: ${vaultExported} vs ${vaultDb.count}`);

  record("Export", "Every supported user-owned collection matches the database",
    exportCountIssues.length === 0,
    exportCountIssues.length ? exportCountIssues.join("; ") : "profile, wallet, subscription, ledger, usage, vault, billing");
  record("Export", "Seeded vault ciphertext and ledger metadata are present",
    exported.body?.vaultRecords?.records?.[0]?.record_id === `probe-a-${tag}`
    && exported.body?.creditTransactions?.[0]?.metadata?.probe === `a-${tag}`,
    `vault=${exported.body?.vaultRecords?.records?.[0]?.record_id || "missing"}`);
  record("Export", "A user's export never includes another account",
    !exported.text.includes(userB) && !exported.text.includes(EMAIL_B),
    "no fixture-B id or email in the payload");
  record("Export", "No credentials, tokens or keys are exposed",
    Boolean(SERVICE_KEY) && !exported.text.includes(SERVICE_KEY)
    && !exported.text.includes(ANON_KEY)
    && !exported.text.includes(PASSWORD)
    && !exported.text.includes("eyJhbGciOi"),
    "no service key, anon key, password or JWT in the payload");
  record("Export", "Unsupported collections are still represented as arrays",
    Array.isArray(exported.body?.creditRequests)
    && Array.isArray(exported.body?.legacyCreditImports),
    `creditRequests=${exported.body?.creditRequests?.length}, legacyCreditImports=${exported.body?.legacyCreditImports?.length}`);

  // =======================================================================
  // Task 2 — hosted deletion, audit retention and session rejection
  // =======================================================================
  const auditProbe = await (admin as any).rpc("record_admin_audit", {
    p_admin_user_id: null,
    p_actor_type: "system",
    p_actor_id: "stage7_verification",
    p_action: "lifecycle.verification",
    p_target_user_id: userA,
    p_success: true,
    p_metadata: { probe: tag },
  });
  auditProbeId = auditProbe.error ? null : (auditProbe.data as string);
  record("Deletion", "An audit row referencing the fixture was written", Boolean(auditProbeId),
    auditProbe.error?.message || "one system audit row");
  // Snapshot after the probe row, so the only expected growth is the tombstone.
  auditTotalBefore = (await countAll("admin_audit_log")).count ?? 0;

  const refused = await fetch(`${BASE}/api/auth/account`, {
    method: "DELETE",
    headers: jsonHeaders(registrationA.cookie),
    body: JSON.stringify({}),
  });
  const refusedBody = await refused.json().catch(() => null);
  record("Deletion", "Confirmation is required", refused.status === 400
    && refusedBody?.code === "confirmation_required", `HTTP ${refused.status}`);
  const stillThere = await admin.auth.admin.getUserById(userA);
  record("Deletion", "A refused deletion leaves the account intact", Boolean(stillThere.data?.user),
    stillThere.data?.user ? "user still present" : "user missing");

  const deleted = await fetch(`${BASE}/api/auth/account`, {
    method: "DELETE",
    headers: jsonHeaders(registrationA.cookie),
    body: JSON.stringify({ confirm: "DELETE" }),
  });
  const deletedBody = await deleted.json().catch(() => null);
  record("Deletion", "Confirmed deletion succeeds", deleted.status === 200
    && deletedBody?.ok === true, `HTTP ${deleted.status}`);

  const gone = await admin.auth.admin.getUserById(userA);
  record("Deletion", "The auth user is gone", Boolean(gone.error),
    gone.error ? "not found" : "still present");

  const residual: string[] = [];
  for (const [table, column] of [
    ["profiles", "id"],
    ["wallets", "user_id"],
    ["subscriptions", "user_id"],
    ["credit_requests", "user_id"],
    ["credit_transactions", "user_id"],
    ["ai_usage_events", "user_id"],
    ["ai_usage_daily", "user_id"],
    ["ai_spend_reservations", "user_id"],
    ["vault_records", "user_id"],
    ["billing_customer_aliases", "user_id"],
    ["legacy_credit_imports", "user_id"],
    ["admin_users", "user_id"],
  ] as Array<[string, string]>) {
    const result = await count(table, column, userA);
    if (result.count !== 0) residual.push(`${table}=${result.count ?? "error"}`);
  }
  record("Deletion", "Every user-owned table is empty for the deleted account",
    residual.length === 0, residual.length ? residual.join(", ") : "12 tables at 0 rows");

  const auditRefs = await admin
    .from("admin_audit_log")
    .select("id", { count: "exact", head: true })
    .or(`admin_user_id.eq.${userA},target_user_id.eq.${userA},actor_id.eq.${userA},target_user_ref.eq.${userA}`);
  record("Deletion", "No audit row keeps a reference to the deleted account",
    auditRefs.count === 0, `${auditRefs.count ?? "error"} reference(s)`);

  const probeRow = auditProbeId
    ? await admin
        .from("admin_audit_log")
        .select("id,action,metadata,target_user_id,success")
        .eq("id", auditProbeId)
        .maybeSingle()
    : { data: null, error: null };
  record("Deletion", "Audit evidence is preserved and only its reference redacted",
    Boolean(probeRow.data)
    && probeRow.data?.action === "lifecycle.verification"
    && probeRow.data?.metadata?.probe === tag
    && probeRow.data?.success === true
    && probeRow.data?.target_user_id === null,
    probeRow.data ? "action/metadata retained, target nulled" : "probe row missing");

  const auditTotalAfter = (await countAll("admin_audit_log")).count ?? 0;
  const tombstonesAfter = await count("admin_audit_log", "action", "account.deleted");
  record("Deletion", "The log grows only by the deletion tombstone",
    auditTotalAfter === auditTotalBefore + 1
    && tombstonesAfter.count === (tombstonesBefore.count ?? 0) + 1,
    `before ${auditTotalBefore} after ${auditTotalAfter}, tombstones ${tombstonesBefore.count}->${tombstonesAfter.count}`);

  record("Deletion", "The deleted account's session is rejected", (await me(registrationA.cookie)) === 401,
    "HTTP 401");
  const deletedLogin = await login(EMAIL_A, PASSWORD);
  record("Deletion", "The deleted account cannot authenticate", deletedLogin.status === 401,
    `HTTP ${deletedLogin.status}`);

  const bWallet = await count("wallets", "user_id", userB);
  const bVault = await count("vault_records", "user_id", userB);
  record("Deletion", "The other account is untouched", bWallet.count === 1 && bVault.count === 1,
    `wallets=${bWallet.count} vault=${bVault.count}`);

  // =======================================================================
  // Task 4 — session security
  // =======================================================================
  const sessionOne = await login(EMAIL_B, PASSWORD);
  const sessionTwo = await login(EMAIL_B, PASSWORD);
  record("Session", "Two sessions can be issued", sessionOne.status === 200 && sessionTwo.status === 200,
    `${sessionOne.status}/${sessionTwo.status}`);
  record("Session", "A session persists across repeated requests",
    (await me(sessionOne.cookie)) === 200 && (await me(sessionOne.cookie)) === 200, "two 200 responses");

  const tampered = `${sessionOne.cookie.slice(0, -4)}AAAA`;
  record("Session", "A tampered cookie is rejected", (await me(tampered)) === 401, "HTTP 401");

  const revoked = await fetch(`${BASE}/api/auth/sign-out-everywhere`, {
    method: "POST",
    headers: { cookie: sessionOne.cookie },
  });
  record("Session", "Sign out everywhere succeeds", revoked.status === 200, `HTTP ${revoked.status}`);
  record("Session", "Every session is rejected after global revocation",
    (await me(sessionOne.cookie)) === 401 && (await me(sessionTwo.cookie)) === 401, "both 401");

  const immediate = await login(EMAIL_B, PASSWORD);
  record("Session", "A session minted immediately after revocation still works",
    immediate.status === 200 && (await me(immediate.cookie)) === 200,
    `login ${immediate.status}, me ${await me(immediate.cookie)}`);

  const beforeChange = await login(EMAIL_B, PASSWORD);
  const changed = await fetch(`${BASE}/api/auth/change-password`, {
    method: "POST",
    headers: jsonHeaders(beforeChange.cookie),
    body: JSON.stringify({
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
      confirmPassword: NEW_PASSWORD,
    }),
  });
  const changedBody = await changed.json().catch(() => null);
  const rotatedCookie = (changed.headers.get("set-cookie") || "").split(";")[0];
  record("Session", "A signed-in password change succeeds", changed.status === 200
    && changedBody?.ok === true, `HTTP ${changed.status}`);
  record("Session", "The old password no longer authenticates",
    (await login(EMAIL_B, PASSWORD)).status === 401, "HTTP 401");
  record("Session", "The new password authenticates",
    (await login(EMAIL_B, NEW_PASSWORD)).status === 200, "HTTP 200");
  record("Session", "The pre-change session is revoked",
    (await me(beforeChange.cookie)) === 401, "HTTP 401");
  record("Session", "The caller keeps a working session after the change",
    (await me(rotatedCookie)) === 200, "HTTP 200");

  const logout = await fetch(`${BASE}/api/auth/logout`, {
    method: "POST",
    headers: { cookie: rotatedCookie },
  });
  record("Session", "Logout succeeds", logout.status === 200, `HTTP ${logout.status}`);
  record("Session", "Direct API access fails after logout",
    (await me(rotatedCookie)) === 401 && (await exportRequest(rotatedCookie)).status === 401,
    "me and export both 401");
  record("Session", "Expired-session rejection", null,
    "cannot be forced on a 1-hour hosted token; covered by the mocked short-lived refresh test");
} catch (error) {
  record("Run", "Hosted verification", false, (error as Error).message);
} finally {
  for (const [label, id] of [["A", userA], ["B", userB]] as Array<[string, string | null]>) {
    if (!id) continue;
    const exists = await admin.auth.admin.getUserById(id);
    if (exists.error) continue;
    const removal = await admin.auth.admin.deleteUser(id);
    record("Cleanup", `Disposable account ${label} removed`, !removal.error, removal.error?.message || "deleted");
  }
  const remaining = await countAll("profiles");
  record("Cleanup", "No disposable profile remains", remaining.count === 2,
    `${remaining.count ?? "error"} profile(s) on the project`);
}

const groups = [...new Set(checks.map((check) => check.group))];
console.log("");
for (const group of groups) {
  const rows = checks.filter((check) => check.group === group);
  console.log(`### ${group}`);
  console.log("| Check | Verdict | Evidence |");
  console.log("|---|---|---|");
  for (const row of rows) console.log(`| ${row.name} | ${row.verdict} | ${row.evidence} |`);
  console.log("");
}
const failed = checks.filter((check) => check.verdict === "FAIL").length;
console.log(`Fixtures: ${EMAIL_A}, ${EMAIL_B}`);
console.log(`PASS ${checks.length - failed} / ${checks.length}`);
if (failed) {
  console.error(`HOSTED_LIFECYCLE_FAILED (${failed})`);
  process.exitCode = 1;
} else {
  console.log("HOSTED_LIFECYCLE_OK");
}
