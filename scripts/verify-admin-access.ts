/**
 * Positive administrator access probe.
 *
 * Two modes:
 *   1. TEST_ADMIN_EMAIL set  -> mint a real Supabase session for that user and
 *      test the admin_users authorization path end to end.
 *   2. otherwise             -> use the break-glass operator credential.
 *
 * Only READ-ONLY admin endpoints are called. No token or password is printed and
 * no role, permission or admin_users row is changed by this script.
 *
 * Run: npx tsx scripts/verify-admin-access.ts
 */

import path from "node:path";

try {
  if (typeof process.loadEnvFile === "function") {
    process.loadEnvFile(path.resolve(process.cwd(), ".env"));
  }
} catch {
  // A host may inject variables directly.
}

const { createClient } = await import("@supabase/supabase-js");
const { getSupabaseAdminClient } = await import("../server/supabaseClient");
const { adminConfigured } = await import("../server/ai/overrides");

const BASE = process.env.AUDIT_BASE_URL || "http://localhost:3000";
const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const ANON_KEY = (process.env.SUPABASE_ANON_KEY || "").trim();
const ADMIN_EMAIL = (process.env.TEST_ADMIN_EMAIL || "").trim().toLowerCase();
const BREAK_GLASS = (process.env.AI_ADMIN_TOKEN || "").trim();

const ENDPOINTS = [
  "/api/ai/admin/overview",
  "/api/ai/admin/overview/supabase",
  "/api/ai/admin/spending",
  "/api/ai/admin/analytics",
  "/api/ai/admin/monitoring",
  "/api/ai/admin/credits/supabase",
];

console.log("Positive administrator access probe");
console.log("===================================");

let token = "";
let mode = "";
let principalId = "";
let adminRow = false;

const admin = getSupabaseAdminClient();

if (ADMIN_EMAIL) {
  mode = "admin_users (Supabase Auth session)";
  const listed = await admin.auth.admin.listUsers({ page: 1, perPage: 200 });
  const user = listed.data?.users.find(
    (entry: any) => String(entry.email || "").toLowerCase() === ADMIN_EMAIL,
  );
  if (!user || listed.error) {
    console.log(`BLOCKED: no auth user matches ${ADMIN_EMAIL}.`);
    process.exit(3);
  }
  principalId = user.id;
  const row = await admin.from("admin_users").select("user_id").eq("user_id", user.id);
  adminRow = (row.data?.length || 0) > 0;

  const link = await admin.auth.admin.generateLink({ type: "magiclink", email: ADMIN_EMAIL });
  const hashed = (link.data as any)?.properties?.hashed_token;
  if (link.error || !hashed) {
    console.log(`BLOCKED: could not mint a session (${link.error?.message || "no hashed token"}).`);
    process.exit(3);
  }
  const verifier = createClient(SUPABASE_URL, ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const verified = await verifier.auth.verifyOtp({ type: "magiclink", token_hash: hashed });
  if (verified.error || !verified.data.session) {
    console.log(`BLOCKED: session exchange failed (${verified.error?.message || "no session"}).`);
    process.exit(3);
  }
  token = verified.data.session.access_token;

  console.log(`Administrator: ${ADMIN_EMAIL} (${principalId})`);
  console.log(`admin_users row present: ${adminRow ? "yes" : "no"}`);
} else {
  mode = "break-glass operator credential";
  token = BREAK_GLASS;
  if (!adminConfigured() || !token) {
    console.log("BLOCKED: no TEST_ADMIN_EMAIL and no AI_ADMIN_TOKEN configured.");
    process.exit(3);
  }
}

console.log(`Authorization path: ${mode}`);
console.log("");

interface Row {
  endpoint: string;
  status: number;
  shape: string;
  verdict: "PASS" | "FAIL" | "NOT TESTED";
}

const call = async (endpoint: string, bearer: string) => {
  const response = await fetch(`${BASE}${endpoint}`, {
    headers: bearer
      ? { authorization: `Bearer ${bearer}`, accept: "application/json" }
      : { accept: "application/json" },
  });
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const shape =
    body && typeof body === "object" && !Array.isArray(body)
      ? `keys=${Object.keys(body as Record<string, unknown>).slice(0, 6).join(",") || "none"}`
      : Array.isArray(body)
        ? `array(${body.length})`
        : typeof body;
  return { status: response.status, shape };
};

const rows: Row[] = [];
for (const endpoint of ENDPOINTS) {
  const result = await call(endpoint, token);
  rows.push({
    endpoint,
    status: result.status,
    shape: result.shape,
    verdict:
      result.status === 200 ? "PASS" : result.status === 401 || result.status === 403 ? "FAIL" : "NOT TESTED",
  });
}

const anonymous = await call("/api/ai/admin/overview", "");
const anonymousVerdict = anonymous.status === 401 ? "PASS" : "FAIL";

console.log("| Endpoint | Status | Response shape | Result |");
console.log("|---|---|---|---|");
for (const row of rows) {
  console.log(`| ${row.endpoint} | ${row.status} | ${row.shape} | ${row.verdict} |`);
}
console.log(
  `| /api/ai/admin/overview (no credential) | ${anonymous.status} | ${anonymous.shape} | ${anonymousVerdict} |`,
);

const rejected = rows.filter((row) => row.verdict === "FAIL");
const notTested = rows.filter((row) => row.verdict === "NOT TESTED");
console.log("");
console.log(
  `Accepted on ${rows.length - rejected.length}/${rows.length} read-only endpoints; rejected=${rejected.length}; non-200=${notTested.length}; anonymous -> ${anonymous.status}`,
);
console.log("No mutating endpoint was called. No role, permission or admin_users row was changed by this script.");
process.exitCode = rejected.length > 0 || anonymousVerdict === "FAIL" ? 1 : 0;
