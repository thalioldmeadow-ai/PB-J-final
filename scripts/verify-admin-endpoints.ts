/**
 * Administrator endpoint coverage probe.
 *
 * Mints a real session for TEST_ADMIN_EMAIL and exercises every administrator
 * route:
 *
 *   - all read endpoints must answer 200 for the administrator;
 *   - every mutating route must pass authorization. By default the probe only
 *     uses non-mutating payloads (/settings/test dry run, /test with a bad
 *     provider). With --mutations it also sends deliberately invalid bodies,
 *     expecting a 4xx validation error (never 401/403/503), which proves the
 *     route was reached without changing data. Failed attempts may be recorded
 *     by routes that audit before validating;
 *   - anonymous callers must get 401 and an optional ordinary account
 *     (TEST_ACCOUNT_A_EMAIL) must get 403 on every route.
 *
 * No password or token is printed, and no valid mutation is sent.
 *
 * Run: TEST_ADMIN_EMAIL=you@example.com npx tsx scripts/verify-admin-endpoints.ts
 */

import path from "node:path";

try {
  if (typeof process.loadEnvFile === "function") {
    process.loadEnvFile(path.resolve(process.cwd(), ".env"));
  }
} catch {
  // injected env is fine
}

const { createClient } = await import("@supabase/supabase-js");
const { getSupabaseAdminClient } = await import("../server/supabaseClient");

const BASE = process.env.AUDIT_BASE_URL || "http://localhost:3000";
const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const ANON_KEY = (process.env.SUPABASE_ANON_KEY || "").trim();
const ADMIN_EMAIL = (process.env.TEST_ADMIN_EMAIL || "").trim().toLowerCase();
const ORDINARY_EMAIL = (process.env.TEST_ACCOUNT_A_EMAIL || "").trim().toLowerCase();
const INCLUDE_MUTATIONS = process.argv.includes("--mutations");

if (!ADMIN_EMAIL) {
  console.log("BLOCKED: set TEST_ADMIN_EMAIL to the provisioned administrator address.");
  process.exit(3);
}

const admin = getSupabaseAdminClient();

interface Case {
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  expectation: "ok" | "validation";
  label: string;
}

const READ_CASES: Case[] = [
  { method: "GET", path: "/api/ai/admin/overview", expectation: "ok", label: "dashboard overview" },
  { method: "GET", path: "/api/ai/admin/overview/supabase", expectation: "ok", label: "Supabase aggregates" },
  { method: "GET", path: "/api/ai/admin/spending", expectation: "ok", label: "spending controls" },
  { method: "GET", path: "/api/ai/admin/analytics?preset=last7", expectation: "ok", label: "AI analytics" },
  { method: "GET", path: "/api/ai/admin/monitoring?preset=last7", expectation: "ok", label: "activity monitoring" },
  { method: "GET", path: "/api/ai/admin/credits", expectation: "ok", label: "credit overview" },
  { method: "GET", path: "/api/ai/admin/credits/supabase", expectation: "ok", label: "credit management" },
];

// Non-mutating probes: dry-run settings preview and a bad provider choice.
const SAFE_MUTATION_CASES: Case[] = [
  {
    method: "POST",
    path: "/api/ai/admin/settings/test",
    body: {},
    expectation: "ok",
    label: "settings preview (dry run)",
  },
  {
    method: "POST",
    path: "/api/ai/admin/test",
    body: { provider: "not-a-provider" },
    expectation: "validation",
    label: "provider test (invalid choice)",
  },
];

// Invalid bodies only: authorization is proven by a validation/4xx response.
// Routes that audit before validating will record a failed attempt.
const MUTATION_CASES: Case[] = [
  { method: "POST", path: "/api/ai/admin/spending/settings", body: { confirm: true, reason: "probe" }, expectation: "validation", label: "spending settings" },
  { method: "POST", path: "/api/ai/admin/spending/emergency", body: { confirm: true, reason: "probe" }, expectation: "validation", label: "AI pause control" },
  { method: "POST", path: "/api/ai/admin/monitoring/alerts/review", body: {}, expectation: "validation", label: "alert review" },
  { method: "POST", path: "/api/ai/admin/credits/supabase/settings", body: {}, expectation: "validation", label: "credit settings" },
  { method: "POST", path: "/api/ai/admin/credits/supabase/adjustments", body: { userId: "", delta: 1, reason: "probe" }, expectation: "validation", label: "credit adjustment" },
  // This route ignores unknown action keys and persists only recognised ones, so an
  // empty save is the authorization probe: 200 for the administrator, 401/403 for
  // everyone else. Unknown-key validation is a documented hardening follow-up.
  { method: "POST", path: "/api/ai/admin/credits/settings", body: { actions: {} }, expectation: "ok", label: "action prices (no-op save)" },
  { method: "POST", path: "/api/ai/admin/credits/plan", body: { userId: "not-a-user", plan: "gold" }, expectation: "validation", label: "plan change" },
  { method: "POST", path: "/api/ai/admin/users/ai", body: {}, expectation: "validation", label: "per-user AI toggle" },
  { method: "POST", path: "/api/ai/admin/credits/status", body: { userId: "not-a-user", status: "nope" }, expectation: "validation", label: "subscription status" },
  { method: "POST", path: "/api/ai/admin/settings", body: { defaultModel: "missing-provider:missing-model" }, expectation: "validation", label: "AI settings" },
];

const mint = async (email: string) => {
  const link = await admin.auth.admin.generateLink({ type: "magiclink", email });
  const hashed = (link.data as any)?.properties?.hashed_token;
  if (link.error || !hashed) return { error: link.error?.message || "no hashed token" };
  const verifier = createClient(SUPABASE_URL, ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const verified = await verifier.auth.verifyOtp({ type: "magiclink", token_hash: hashed });
  if (verified.error || !verified.data.session) {
    return { error: verified.error?.message || "no session" };
  }
  return { token: verified.data.session.access_token, userId: verified.data.session.user.id };
};

const call = async (testCase: Case, token: string | null) => {
  const response = await fetch(`${BASE}${testCase.path}`, {
    method: testCase.method,
    headers: {
      accept: "application/json",
      ...(testCase.body === undefined ? {} : { "content-type": "application/json" }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: testCase.body === undefined ? undefined : JSON.stringify(testCase.body),
  });
  let body: any = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, code: String(body?.code || body?.error || "").slice(0, 42) };
};

// A burst of administrator requests can outrun the service-role admin_users lookup,
// which surfaces as a 503. Retry that specific upstream failure once; a real
// authorization or validation result is never retried.
const callAdmin = async (testCase: Case, token: string) => {
  const first = await call(testCase, token);
  if (first.status === 503 && first.code === "supabase_admin_lookup_unavailable") {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return call(testCase, token);
  }
  return first;
};

const adminSession = await mint(ADMIN_EMAIL);
if ("error" in adminSession) {
  console.log(`BLOCKED: could not mint an administrator session (${adminSession.error}).`);
  process.exit(3);
}
const adminToken = adminSession.token;

let ordinaryToken: string | null = null;
if (ORDINARY_EMAIL) {
  const ordinary = await mint(ORDINARY_EMAIL);
  if ("error" in ordinary) {
    console.log(`BLOCKED: could not mint the ordinary-account session (${ordinary.error}).`);
    process.exit(3);
  }
  ordinaryToken = ordinary.token;
}

const cases = [...READ_CASES, ...SAFE_MUTATION_CASES, ...(INCLUDE_MUTATIONS ? MUTATION_CASES : [])];
const rows: Array<{ label: string; path: string; admin: string; anon: string; ordinary: string; verdict: string }> = [];
let failures = 0;

for (const testCase of cases) {
  const adminResult = await callAdmin(testCase, adminToken);
  const anonResult = await call(testCase, null);
  const ordinaryResult = ordinaryToken ? await call(testCase, ordinaryToken) : null;

  // A minted session is password-level (AAL1). Once an administrator has a
  // verified factor, the correct server answer is an MFA refusal, not 200, so
  // that is recorded as enforcement rather than as a failed probe.
  const mfaBlocked =
    adminResult.status === 403 &&
    (adminResult.code === "mfa_required" || adminResult.code === "mfa_enrollment_required");

  const adminOk =
    mfaBlocked ||
    (testCase.expectation === "ok"
      ? adminResult.status === 200
      : adminResult.status >= 400 && adminResult.status < 500 && adminResult.status !== 401 && adminResult.status !== 403);
  const anonOk = anonResult.status === 401;
  const ordinaryOk = ordinaryResult ? ordinaryResult.status === 403 : true;

  if (!adminOk || !anonOk || !ordinaryOk) failures += 1;
  rows.push({
    label: testCase.label,
    path: `${testCase.method} ${testCase.path.replace("?preset=last7", "")}`,
    admin: `${adminResult.status}${adminResult.code ? ` ${adminResult.code}` : ""}`,
    anon: String(anonResult.status),
    ordinary: ordinaryResult ? `${ordinaryResult.status}${ordinaryResult.code ? ` ${ordinaryResult.code}` : ""}` : "not tested",
    verdict: !(adminOk && anonOk && ordinaryOk)
      ? "FAIL"
      : mfaBlocked
        ? "PASS (MFA enforced for AAL1)"
        : "PASS",
  });
}

console.log("");
console.log("| Route | Administrator | Anonymous | Ordinary user | Result |");
console.log("|---|---|---|---|---|");
for (const row of rows) {
  console.log(`| ${row.label} (${row.path}) | ${row.admin} | ${row.anon} | ${row.ordinary} | ${row.verdict} |`);
}
console.log("");
console.log(
  `Routes checked: ${rows.length}; failed: ${failures}; mutating probes: ${INCLUDE_MUTATIONS ? "included (invalid bodies only)" : "not included"}.`,
);
console.log(
  INCLUDE_MUTATIONS
    ? "Invalid mutation bodies were sent; routes that audit before validating may have recorded failed attempts."
    : "No mutating request was sent. Re-run with --mutations to prove authorization on mutating routes.",
);
console.log("No password or token was printed.");
process.exit(failures > 0 ? 1 : 0);
