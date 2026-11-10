/**
 * Authorised administrator mutation test — disposable data only.
 *
 * Creates (or reuses) ONE disposable administrator and ONE disposable ordinary
 * account, performs real admin mutations against the disposable account, then
 * removes the administrator privilege and attempts to delete both accounts. It
 * never adjusts a real user's balance or subscription:
 *
 *   - the adjustment target is a fixture account this script owns;
 *   - every other wallet's balance is snapshotted before and after and must be
 *     unchanged;
 *   - cleanup removes only the fixture admin privilege.
 *
 * Fixtures are reused between runs so repeated audits do not accumulate
 * accounts. Account deletion itself may be blocked by the append-only
 * admin audit trigger (see docs/security-verification.md); the script reports
 * that honestly instead of claiming the accounts were removed.
 *
 * Run: npx tsx scripts/verify-admin-mutations.ts
 */

import path from "node:path";
import { randomUUID } from "node:crypto";

try {
  if (typeof process.loadEnvFile === "function") {
    process.loadEnvFile(path.resolve(process.cwd(), ".env"));
  }
} catch {
  // A host may inject variables directly.
}

const { createClient } = await import("@supabase/supabase-js");
const { getSupabaseAdminClient } = await import("../server/supabaseClient");

const BASE = process.env.AUDIT_BASE_URL || "http://localhost:3000";
const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const ANON_KEY = (process.env.SUPABASE_ANON_KEY || "").trim();
const stamp = Date.now().toString(36);
const ADMIN_EMAIL = `pbj.admin.mutation.${stamp}@example.com`;
const TARGET_EMAIL = `pbj.mutation.${stamp}@example.com`;

const admin = getSupabaseAdminClient();

interface Check {
  name: string;
  verdict: "PASS" | "FAIL" | "NOT TESTED";
  evidence: string;
}
const checks: Check[] = [];
const record = (name: string, ok: boolean | null, evidence: string) =>
  checks.push({ name, verdict: ok === null ? "NOT TESTED" : ok ? "PASS" : "FAIL", evidence });

const post = async (pathname: string, body: unknown, bearer: string) => {
  const response = await fetch(`${BASE}${pathname}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify(body),
  });
  let parsed: any = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  return { status: response.status, body: parsed };
};

const get = async (pathname: string, bearer: string) => {
  const response = await fetch(`${BASE}${pathname}`, {
    headers: bearer ? { authorization: `Bearer ${bearer}`, accept: "application/json" } : {},
  });
  let parsed: any = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  return { status: response.status, body: parsed };
};

const mintSession = async (email: string) => {
  const link = await admin.auth.admin.generateLink({ type: "magiclink", email });
  const hashed = (link.data as any)?.properties?.hashed_token;
  if (link.error || !hashed) return { error: link.error?.message || "no hashed token" };
  const verifier = createClient(SUPABASE_URL, ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const verified = await verifier.auth.verifyOtp({ type: "magiclink", token_hash: hashed });
  if (verified.error || !verified.data.session) return { error: verified.error?.message || "no session" };
  return { token: verified.data.session.access_token };
};

const listUsers = async () => {
  const listed = await admin.auth.admin.listUsers({ page: 1, perPage: 200 });
  if (listed.error) return [];
  return (listed.data?.users || []).map((user: any) => ({
    id: String(user.id),
    email: String(user.email || "").toLowerCase(),
  }));
};

const createAccount = async (email: string, displayName: string) =>
  admin.auth.admin.createUser({
    email,
    email_confirm: true,
    password: `Pbj-Mut-${randomUUID()}!9`,
    user_metadata: { display_name: displayName },
  });

console.log("Authorised administrator mutation test (disposable data)");
console.log("=========================================================");

let adminId = "";
let targetId = "";
let targetToken = "";
let adminPrivilegeRemoved = false;

const cleanup = async () => {
  const notes: string[] = [];
  for (const [label, id] of [
    ["admin", adminId],
    ["target", targetId],
  ] as const) {
    if (!id) continue;
    const removed = await admin.from("admin_users").delete().eq("user_id", id);
    if (removed.error) notes.push(`${label} admin_users delete failed: ${removed.error.message}`);
  }
  for (const [label, id] of [
    ["admin", adminId],
    ["target", targetId],
  ] as const) {
    if (!id) continue;
    const deleted = await admin.auth.admin.deleteUser(id);
    notes.push(`${label}: ${deleted.error ? `account retained (${deleted.error.message})` : "account removed"}`);
  }
  const rowsLeft = await admin
    .from("admin_users")
    .select("user_id")
    .in("user_id", [adminId, targetId].filter(Boolean));
  adminPrivilegeRemoved = (rowsLeft.data?.length || 0) === 0;
  console.log(`Cleanup: ${notes.join("; ") || "nothing to clean"}`);
  console.log(
    adminPrivilegeRemoved
      ? "Cleanup: no administrative privilege remains for either fixture."
      : "Cleanup WARNING: an admin_users row remains for a fixture account.",
  );
};

try {
  const existing = await listUsers();
  const pickLatest = (pattern: RegExp) =>
    existing.filter((user) => pattern.test(user.email)).sort((left, right) => left.email.localeCompare(right.email)).pop();

  const existingAdmin = pickLatest(/^pbj\.admin\.mutation\./);
  const existingTarget = pickLatest(/^pbj\.mutation\./);

  adminId = existingAdmin?.id || "";
  targetId = existingTarget?.id || "";
  const reused = Boolean(adminId && targetId);

  if (!adminId) {
    const created = await createAccount(ADMIN_EMAIL, "PBJ Mutation Admin");
    if (created.error || !created.data?.user?.id) {
      console.log(`FAIL: could not create the disposable administrator: ${created.error?.message}`);
    } else {
      adminId = created.data.user.id;
    }
  }
  if (!targetId) {
    const created = await createAccount(TARGET_EMAIL, "PBJ Mutation Target");
    if (created.error || !created.data?.user?.id) {
      console.log(`FAIL: could not create the disposable target: ${created.error?.message}`);
    } else {
      targetId = created.data.user.id;
    }
  }

  const adminRow = adminId
    ? await admin.from("admin_users").upsert({ user_id: adminId }).select("user_id").maybeSingle()
    : { data: null, error: { message: "no administrator account" } };

  const adminSession = adminId ? await mintSession((existingAdmin?.email || ADMIN_EMAIL)) : { error: "no admin" };
  const targetSession = targetId ? await mintSession(existingTarget?.email || TARGET_EMAIL) : { error: "no target" };
  const adminToken = "token" in adminSession ? adminSession.token : "";
  targetToken = "token" in targetSession ? targetSession.token : "";

  console.log(
    `Fixtures: ${reused ? "reused existing" : "created"} admin=${adminId ? adminId.slice(0, 8) : "none"} target=${
      targetId ? targetId.slice(0, 8) : "none"
    }`,
  );
  console.log("");

  record(
    "Disposable administrator and target available",
    Boolean(adminId && targetId && adminToken && targetToken && !adminRow.error),
    `admin=${adminId ? adminId.slice(0, 8) : "none"} admin_users=${
      adminRow.error ? adminRow.error.message : "row present"
    } target=${targetId ? targetId.slice(0, 8) : "none"} sessions=${adminToken ? "admin" : "none"}/${
      targetToken ? "target" : "none"
    }${reused ? " (reused fixtures)" : ""}`,
  );

  if (adminId && targetId && adminToken && targetToken && !adminRow.error) {
    // Snapshot every wallet except the two disposable accounts.
    const before = await admin.from("wallets").select("user_id,balance");
    const disposable = new Set([adminId, targetId]);
    const baseline = new Map<string, number>(
      (before.data || [])
        .filter((row: any) => !disposable.has(String(row.user_id)))
        .map((row: any) => [String(row.user_id), Number(row.balance)]),
    );

    const targetWallet = await admin.from("wallets").select("balance").eq("user_id", targetId).maybeSingle();
    const startBalance = Number(targetWallet.data?.balance ?? -1);
    const auditBefore = await admin.from("admin_audit_log").select("*", { count: "exact", head: true });
    const requestId = `mutprobe${stamp}`.slice(0, 40);

    record(
      "Disposable target has a funded wallet",
      startBalance >= 0,
      `balance=${startBalance}`,
    );

    // ---------------------------------------------------- authorised mutation
    const mutation = await post(
      "/api/ai/admin/credits/supabase/adjustments",
      { userId: targetId, delta: 25, reason: "authorised mutation probe", requestId },
      adminToken,
    );
    const walletAfter = await admin.from("wallets").select("balance").eq("user_id", targetId).maybeSingle();
    const transactions = await admin
      .from("credit_transactions")
      .select("kind,credits_delta,balance_before,balance_after,idempotency_key,metadata")
      .eq("user_id", targetId)
      .eq("kind", "admin_adjustment")
      .order("created_at", { ascending: false })
      .limit(1);
    const auditAfter = await admin.from("admin_audit_log").select("*", { count: "exact", head: true });
    const auditRows = await admin
      .from("admin_audit_log")
      .select("action,success,target_user_id,request_id,metadata")
      .eq("target_user_id", targetId)
      .order("created_at", { ascending: false })
      .limit(5);

    const tx = (transactions.data || [])[0] as any;
    record(
      "Authorised administrator can adjust a disposable balance",
      mutation.status === 200 &&
        Number(mutation.body?.balanceAfter) === startBalance + 25 &&
        Number(walletAfter.data?.balance) === startBalance + 25,
      `POST adjustments -> ${mutation.status} ${mutation.body?.code || "ok"}; response after=${mutation.body?.balanceAfter}; DB balance=${walletAfter.data?.balance}`,
    );
    record(
      "Adjustment is written to the ledger with before/after",
      Boolean(tx) &&
        Number(tx.credits_delta) === 25 &&
        Number(tx.balance_before) === startBalance &&
        Number(tx.balance_after) === startBalance + 25,
      tx
        ? `kind=${tx.kind} delta=${tx.credits_delta} ${tx.balance_before}->${tx.balance_after} key=${tx.idempotency_key} reason=${tx.metadata?.reason || "none"}`
        : "no admin_adjustment transaction row",
    );
    record(
      "Adjustment is audited",
      (auditAfter.count ?? 0) > (auditBefore.count ?? 0) &&
        (auditRows.data || []).some(
          (row: any) => row.success === true && String(row.target_user_id) === targetId && /credit/i.test(String(row.action)),
        ),
      `audit rows ${auditBefore.count} -> ${auditAfter.count}; target rows=${(auditRows.data || []).length}; actions=${
        (auditRows.data || []).map((row: any) => row.action).join(",") || "none"
      }`,
    );

    // ------------------------------------------------------------ idempotency
    const replay = await post(
      "/api/ai/admin/credits/supabase/adjustments",
      { userId: targetId, delta: 25, reason: "authorised mutation probe", requestId },
      adminToken,
    );
    const walletAfterReplay = await admin.from("wallets").select("balance").eq("user_id", targetId).maybeSingle();
    record(
      "Duplicate request id does not double-adjust",
      replay.status === 200 &&
        replay.body?.duplicate === true &&
        Number(walletAfterReplay.data?.balance) === startBalance + 25,
      `replay -> ${replay.status} duplicate=${replay.body?.duplicate}; balance=${walletAfterReplay.data?.balance}`,
    );

    // ------------------------------------------------------ invalid attempts
    const invalidCases: Array<{ name: string; body: Record<string, unknown>; expect: number; code: string }> = [
      { name: "zero delta", body: { userId: targetId, delta: 0, reason: "invalid probe" }, expect: 400, code: "bad_adjustment_amount" },
      { name: "over the ceiling", body: { userId: targetId, delta: 2_000_000, reason: "invalid probe" }, expect: 400, code: "bad_adjustment_amount" },
      { name: "missing reason", body: { userId: targetId, delta: 5, reason: "x" }, expect: 400, code: "adjustment_reason_required" },
      { name: "malformed user id", body: { userId: "not-a-uuid", delta: 5, reason: "invalid probe" }, expect: 400, code: "bad_user_id" },
      { name: "unknown user", body: { userId: randomUUID(), delta: 5, reason: "invalid probe" }, expect: 404, code: "wallet_not_found" },
    ];
    const invalidResults: string[] = [];
    let invalidOk = true;
    for (const testCase of invalidCases) {
      const result = await post(
        "/api/ai/admin/credits/supabase/adjustments",
        { ...testCase.body, requestId: `mutinvalid${stamp}${invalidResults.length}`.slice(0, 40) },
        adminToken,
      );
      const ok = result.status === testCase.expect && result.body?.code === testCase.code;
      if (!ok) invalidOk = false;
      invalidResults.push(`${testCase.name}->${result.status}:${result.body?.code || "no code"}`);
    }
    const walletAfterInvalid = await admin.from("wallets").select("balance").eq("user_id", targetId).maybeSingle();
    record(
      "Invalid adjustments are rejected and change nothing",
      invalidOk && Number(walletAfterInvalid.data?.balance) === startBalance + 25,
      `${invalidResults.join("; ")}; balance=${walletAfterInvalid.data?.balance}`,
    );

    // -------------------------------------------------- ordinary user refusal
    const refused = await post(
      "/api/ai/admin/credits/supabase/adjustments",
      { userId: targetId, delta: 500, reason: "ordinary user attempt", requestId: `mutdenied${stamp}`.slice(0, 40) },
      targetToken,
    );
    const walletAfterRefusal = await admin.from("wallets").select("balance").eq("user_id", targetId).maybeSingle();
    const refusedRead = await get(`/api/ai/admin/credits/supabase/users/${targetId}`, targetToken);
    record(
      "Ordinary user cannot perform the admin mutation",
      [401, 403].includes(refused.status) &&
        Number(walletAfterRefusal.data?.balance) === startBalance + 25 &&
        [401, 403].includes(refusedRead.status),
      `POST -> ${refused.status} ${refused.body?.code || ""}; GET user detail -> ${refusedRead.status}; balance unchanged=${
        Number(walletAfterRefusal.data?.balance) === startBalance + 25
      }`,
    );

    // ------------------------------------ authorised read of the same detail
    const adminRead = await get(`/api/ai/admin/credits/supabase/users/${targetId}`, adminToken);
    record(
      "Authorised administrator can read the user detail",
      adminRead.status === 200,
      `GET /credits/supabase/users/:id -> ${adminRead.status}`,
    );

    // ---------------------------------------------- no real balance affected
    const after = await admin.from("wallets").select("user_id,balance");
    const changedReal: string[] = [];
    for (const row of after.data || []) {
      const id = String((row as any).user_id);
      if (disposable.has(id)) continue;
      const previous = baseline.get(id);
      if (previous !== undefined && previous !== Number((row as any).balance)) {
        changedReal.push(`${id.slice(0, 8)}:${previous}->${(row as any).balance}`);
      }
    }
    record(
      "No real user balance changed",
      changedReal.length === 0,
      changedReal.length === 0
        ? `${baseline.size} non-disposable wallet(s) unchanged`
        : `changed: ${changedReal.join(", ")}`,
    );
  }
} catch (error) {
  record("Harness completed", false, String((error as Error).message || error));
} finally {
  await cleanup();
  record(
    "No disposable administrator privilege remains",
    adminPrivilegeRemoved,
    adminPrivilegeRemoved
      ? "admin_users has no row for either fixture"
      : "an admin_users row remains — remove it manually before leaving this audit",
  );
}

console.log("");
console.log("| Check | Result | Evidence |");
console.log("|---|---|---|");
for (const check of checks) {
  console.log(`| ${check.name} | ${check.verdict} | ${check.evidence.replace(/\|/g, "/")} |`);
}
const failed = checks.filter((check) => check.verdict === "FAIL").length;
console.log("");
console.log(
  `Checks: ${checks.length}; failed ${failed}. Fixture accounts are reused between runs; account deletion may be blocked by the append-only admin audit trigger (docs/security-verification.md).`,
);
process.exitCode = failed === 0 ? 0 : 1;
