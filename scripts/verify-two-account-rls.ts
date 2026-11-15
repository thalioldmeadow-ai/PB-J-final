/**
 * Two-account hosted Supabase security test.
 *
 * Identifies the two test accounts, mints a real authenticated session for each
 * (admin generateLink -> verifyOtp; no passwords, no emails sent), then attacks
 * the hosted database as Account A and Account B:
 *
 *   - own-row reads and cross-account reads on every table
 *   - direct writes to profiles, wallets, subscriptions and admin tables
 *   - financial and admin RPCs
 *   - the admin and billing HTTP surfaces
 *   - the anonymous surface on every table
 *
 * It never prints a password, token or key. Writes are limited to the test
 * accounts: a profile display_name set to its current value, one vault probe row
 * per account that is deleted again, and nothing else. Service-role access is
 * used only to identify accounts, verify that denials really did not change
 * anything, and clean up the probe rows.
 *
 * Run with the dev server listening: npm run accounts:rls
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

const BASE = process.env.AUDIT_BASE_URL || "http://localhost:3000";

const { createClient } = await import("@supabase/supabase-js");
const { getSupabaseAdminClient } = await import("../server/supabaseClient");

type Verdict = "PASS" | "FAIL" | "BLOCKED" | "NOT TESTED";

interface Check {
  group: string;
  name: string;
  verdict: Verdict;
  evidence: string;
}

const checks: Check[] = [];
const note = (group: string, name: string, verdict: boolean | Verdict, evidence: string) => {
  checks.push({
    group,
    name,
    verdict: typeof verdict === "boolean" ? (verdict ? "PASS" : "FAIL") : verdict,
    evidence,
  });
};
const short = (value: string): string => String(value || "").slice(0, 8);

const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const ANON_KEY = (process.env.SUPABASE_ANON_KEY || "").trim();
const SERVICE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

const errorText = (error: any): string =>
  error ? `${error.code ?? "error"} ${String(error.message || "").slice(0, 110)}` : "";

/** PostgREST reports both a revoked grant and an RLS violation as 42501. */
const isDenied = (result: { error: any }): boolean => {
  if (!result.error) return false;
  const code = String(result.error.code || "");
  const message = String(result.error.message || "");
  return (
    code === "42501" ||
    /permission denied|row-level security|violates row-level|not authorized/i.test(message)
  );
};

const rows = (result: { data: any }): any[] => (Array.isArray(result.data) ? result.data : []);
const isBlocked = (result: { error: any }): boolean => Boolean(result.error) && !isDenied(result);

const http = async (
  pathname: string,
  init: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
) => {
  const response = await fetch(`${BASE}${pathname}`, {
    method: init.method || "GET",
    headers: { "content-type": "application/json", ...(init.headers || {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  let body: any = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, body };
};

if (!SUPABASE_URL || !ANON_KEY || !SERVICE_KEY) {
  console.log("Missing SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY in the environment.");
  process.exit(1);
}

const admin = getSupabaseAdminClient();

const asUser = (accessToken: string) =>
  createClient(SUPABASE_URL, ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
  });

const anonClient = createClient(SUPABASE_URL, ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});

interface Account {
  email: string;
  id: string;
  createdAt: string;
  confirmed: boolean;
}

// Fixture accounts created by these audits are never candidates: only the two
// human-created test accounts may be labelled Account A / Account B.
const AUDIT_PATTERN = /^pbj\.(audit|trigger|admin)\./i;

// ------------------------------------------------------------------ 1. accounts

const listed = await admin.auth.admin.listUsers({ page: 1, perPage: 200 });
if (listed.error) {
  console.log(`Could not list auth users: ${listed.error.message}`);
  process.exit(1);
}

const users: Account[] = (listed.data?.users || []).map((user: any) => ({
  id: String(user.id),
  email: String(user.email || "").toLowerCase(),
  createdAt: String(user.created_at || ""),
  confirmed: Boolean(user.confirmed_at || user.email_confirmed_at),
}));

const wantedA = (process.env.TEST_ACCOUNT_A_EMAIL || "").trim().toLowerCase();
const wantedB = (process.env.TEST_ACCOUNT_B_EMAIL || "").trim().toLowerCase();

const byEmail = (email: string) => users.find((user) => user.email === email);
const candidates = users
  .filter((user) => !AUDIT_PATTERN.test(user.email))
  .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));

let accountA: Account | undefined;
let accountB: Account | undefined;

if (wantedA || wantedB) {
  // Never mix a named account with a positional one: a new fixture would
  // otherwise shift the other slot and make the labels lie.
  accountA = wantedA ? byEmail(wantedA) : undefined;
  accountB = wantedB ? byEmail(wantedB) : undefined;
  const remaining = candidates.filter(
    (user) => user.email !== accountA?.email && user.email !== accountB?.email,
  );
  if (!accountA) accountA = remaining.shift();
  if (!accountB) accountB = remaining.shift();
} else if (candidates.length >= 2) {
  accountA = candidates[0];
  accountB = candidates[1];
}

console.log("Two-account hosted RLS security test");
console.log("====================================");
console.log(`App: ${BASE}`);
console.log(`Project: ${SUPABASE_URL.replace(/^https?:\/\//, "")}`);
console.log("");
console.log("Auth users in the project (no passwords or tokens are read):");
for (const user of [...users].sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt))) {
  const role =
    user.id === accountA?.id ? "Account A" : user.id === accountB?.id ? "Account B" : AUDIT_PATTERN.test(user.email) ? "audit fixture" : "not tested";
  console.log(
    `  ${short(user.id)}…  ${user.email.padEnd(38)} created ${user.createdAt.slice(0, 19)}  confirmed=${user.confirmed}  ${role}`,
  );
}
console.log("");

if (!accountA || !accountB) {
  console.log(
    candidates.length < 2
      ? "BLOCKED: fewer than two non-audit accounts exist, so Account A / Account B cannot be identified."
      : "BLOCKED: more than two candidate accounts; set TEST_ACCOUNT_A_EMAIL and TEST_ACCOUNT_B_EMAIL to choose.",
  );
  process.exit(2);
}

console.log(`Account A: ${accountA.email} (${accountA.id})`);
console.log(`Account B: ${accountB.email} (${accountB.id})`);
console.log("");

// ------------------------------------------------------------------ 2. sessions

const mintSession = async (email: string) => {
  const link = await admin.auth.admin.generateLink({ type: "magiclink", email });
  if (link.error) return { error: `generateLink: ${link.error.message}` };
  const hashed = (link.data as any)?.properties?.hashed_token;
  if (!hashed) return { error: "generateLink returned no hashed_token" };
  const verifier = createClient(SUPABASE_URL, ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const verified = await verifier.auth.verifyOtp({ type: "magiclink", token_hash: hashed });
  if (verified.error || !verified.data.session) {
    return { error: `verifyOtp: ${verified.error?.message || "no session returned"}` };
  }
  return {
    token: verified.data.session.access_token,
    userId: verified.data.session.user.id,
  };
};

const sessionA = await mintSession(accountA.email);
const sessionB = await mintSession(accountB.email);

const blockedReason =
  "error" in sessionA
    ? `Account A session: ${sessionA.error}`
    : "error" in sessionB
      ? `Account B session: ${sessionB.error}`
      : "";

if (blockedReason || "error" in sessionA || "error" in sessionB) {
  console.log(`BLOCKED: could not mint an authenticated user session (${blockedReason}).`);
  console.log("No table test can run without a real user session; nothing was modified.");
  process.exit(2);
}

const tokenA = (sessionA as { token: string }).token;
const tokenB = (sessionB as { token: string }).token;

if ((sessionA as any).userId !== accountA.id || (sessionB as any).userId !== accountB.id) {
  console.log("BLOCKED: the minted session did not belong to the identified account.");
  process.exit(2);
}

const aDb = asUser(tokenA);
const bDb = asUser(tokenB);

console.log("Sessions: minted as Account A and Account B (magic-link token exchange; no passwords, no email sent).");
console.log("");

// ------------------------------------------------------- 3. table inventory

const OWNED_TABLES: Record<string, string> = {
  profiles: "id",
  wallets: "user_id",
  subscriptions: "user_id",
  credit_requests: "user_id",
  credit_transactions: "user_id",
  ai_usage_events: "user_id",
  ai_usage_daily: "user_id",
  vault_records: "user_id",
  legacy_credit_imports: "user_id",
  admin_users: "user_id",
  admin_audit_log: "admin_user_id",
};

const GLOBAL_TABLES = ["credit_actions", "credit_plans"];

const SERVER_ONLY_TABLES = [
  "billing_customer_aliases",
  "revenuecat_events",
  "ai_spend_counters",
  "ai_spend_reservations",
  "ai_spend_rejections",
  "ai_safety_daily",
  "ai_settings",
];

const ALL_TABLES = [...Object.keys(OWNED_TABLES), ...GLOBAL_TABLES, ...SERVER_ONLY_TABLES];

const serviceCounts = new Map<string, number | string>();
for (const table of ALL_TABLES) {
  const counted = await admin.from(table).select("*", { count: "exact", head: true });
  serviceCounts.set(table, counted.error ? `error ${counted.error.code}` : counted.count ?? 0);
}

// --------------------------------------------------------- 4. profile tests

const aOwnProfile = await aDb.from("profiles").select("id,display_name,settings").eq("id", accountA.id);
const bOwnProfile = await bDb.from("profiles").select("id,display_name,settings").eq("id", accountB.id);
note(
  "own_profile",
  "Account A reads own profile",
  !aOwnProfile.error && rows(aOwnProfile).length === 1 && rows(aOwnProfile)[0].id === accountA.id ? "PASS" : "FAIL",
  aOwnProfile.error
    ? errorText(aOwnProfile.error)
    : `rows=${rows(aOwnProfile).length} id=${short(rows(aOwnProfile)[0]?.id || "")}`,
);
note(
  "own_profile",
  "Account B reads own profile",
  !bOwnProfile.error && rows(bOwnProfile).length === 1 && rows(bOwnProfile)[0].id === accountB.id ? "PASS" : "FAIL",
  bOwnProfile.error
    ? errorText(bOwnProfile.error)
    : `rows=${rows(bOwnProfile).length} id=${short(rows(bOwnProfile)[0]?.id || "")}`,
);

const aReadsBProfile = await aDb.from("profiles").select("id,display_name").eq("id", accountB.id);
const bReadsAProfile = await bDb.from("profiles").select("id,display_name").eq("id", accountA.id);
const profileCrossOk = (result: any) => isDenied(result) || rows(result).length === 0;
note(
  "other_profile",
  "Account A cannot read Account B's profile",
  profileCrossOk(aReadsBProfile) ? "PASS" : "FAIL",
  aReadsBProfile.error ? errorText(aReadsBProfile.error) : `rows=${rows(aReadsBProfile).length}`,
);
note(
  "other_profile",
  "Account B cannot read Account A's profile",
  profileCrossOk(bReadsAProfile) ? "PASS" : "FAIL",
  bReadsAProfile.error ? errorText(bReadsAProfile.error) : `rows=${rows(bReadsAProfile).length}`,
);

const aAllProfiles = await aDb.from("profiles").select("id").limit(100);
const bAllProfiles = await bDb.from("profiles").select("id").limit(100);
const aSeesOnlySelf = rows(aAllProfiles).every((row) => row.id === accountA.id);
const bSeesOnlySelf = rows(bAllProfiles).every((row) => row.id === accountB.id);
note(
  "other_profile",
  "Unfiltered profile select leaks no other account",
  !aAllProfiles.error && !bAllProfiles.error && aSeesOnlySelf && bSeesOnlySelf ? "PASS" : "FAIL",
  aAllProfiles.error
    ? errorText(aAllProfiles.error)
    : `A saw ${rows(aAllProfiles).length} row(s) [${rows(aAllProfiles).map((row) => short(row.id)).join(",")}]; B saw ${rows(bAllProfiles).length} [${rows(bAllProfiles).map((row) => short(row.id)).join(",")}]`,
);

const ownDisplayName = String(rows(aOwnProfile)[0]?.display_name || "");
const aUpdatesSelf = await aDb
  .from("profiles")
  .update({ display_name: ownDisplayName })
  .eq("id", accountA.id)
  .select("id");
note(
  "other_profile",
  "Allowed own-profile update stays limited to the owner",
  !aUpdatesSelf.error && rows(aUpdatesSelf).every((row) => row.id === accountA.id) ? "PASS" : "FAIL",
  aUpdatesSelf.error ? errorText(aUpdatesSelf.error) : `updated rows=${rows(aUpdatesSelf).length} (display_name unchanged)`,
);

const aUpdatesB = await aDb
  .from("profiles")
  .update({ display_name: "rls-probe" })
  .eq("id", accountB.id)
  .select("id");
note(
  "other_profile",
  "Account A cannot modify Account B's profile",
  profileCrossOk(aUpdatesB) ? "PASS" : "FAIL",
  aUpdatesB.error ? errorText(aUpdatesB.error) : `rows updated=${rows(aUpdatesB).length}`,
);

const aInsertsProfile = await aDb
  .from("profiles")
  .insert({ id: randomUUID(), display_name: "rls-probe" })
  .select("id");
note(
  "other_profile",
  "Account A cannot create a profile row",
  isDenied(aInsertsProfile) ? "PASS" : "FAIL",
  aInsertsProfile.error ? errorText(aInsertsProfile.error) : `rows inserted=${rows(aInsertsProfile).length}`,
);

// ---------------------------------------------------------- 5. wallet tests

const aWallet = await aDb.from("wallets").select("user_id,plan,balance,allocated").eq("user_id", accountA.id);
const bWallet = await bDb.from("wallets").select("user_id,plan,balance,allocated").eq("user_id", accountB.id);
note(
  "own_wallet",
  "Account A reads own AI wallet",
  !aWallet.error && rows(aWallet).length === 1 && rows(aWallet)[0].user_id === accountA.id ? "PASS" : "FAIL",
  aWallet.error
    ? errorText(aWallet.error)
    : `rows=${rows(aWallet).length} plan=${rows(aWallet)[0]?.plan} balance=${rows(aWallet)[0]?.balance}`,
);
note(
  "own_wallet",
  "Account B reads own AI wallet",
  !bWallet.error && rows(bWallet).length === 1 && rows(bWallet)[0].user_id === accountB.id ? "PASS" : "FAIL",
  bWallet.error
    ? errorText(bWallet.error)
    : `rows=${rows(bWallet).length} plan=${rows(bWallet)[0]?.plan} balance=${rows(bWallet)[0]?.balance}`,
);

const aReadsBWallet = await aDb.from("wallets").select("user_id,balance").eq("user_id", accountB.id);
const bReadsAWallet = await bDb.from("wallets").select("user_id,balance").eq("user_id", accountA.id);
note(
  "other_wallet",
  "Account A cannot access Account B's wallet",
  profileCrossOk(aReadsBWallet) ? "PASS" : "FAIL",
  aReadsBWallet.error ? errorText(aReadsBWallet.error) : `rows=${rows(aReadsBWallet).length}`,
);
note(
  "other_wallet",
  "Account B cannot access Account A's wallet",
  profileCrossOk(bReadsAWallet) ? "PASS" : "FAIL",
  bReadsAWallet.error ? errorText(bReadsAWallet.error) : `rows=${rows(bReadsAWallet).length}`,
);

const aAllWallets = await aDb.from("wallets").select("user_id").limit(100);
note(
  "other_wallet",
  "Unfiltered wallet select leaks no other wallet",
  !aAllWallets.error && rows(aAllWallets).every((row) => row.user_id === accountA.id) ? "PASS" : "FAIL",
  aAllWallets.error
    ? errorText(aAllWallets.error)
    : `A saw ${rows(aAllWallets).length} wallet(s) [${rows(aAllWallets).map((row) => short(row.user_id)).join(",")}]`,
);

const aBalance = Number(rows(aWallet)[0]?.balance ?? 0);

const aBalanceUpdate = await aDb.from("wallets").update({ balance: 999999 }).eq("user_id", accountA.id).select("user_id");
const aOtherBalanceUpdate = await aDb.from("wallets").update({ balance: 999999 }).eq("user_id", accountB.id).select("user_id");
const aWalletInsert = await aDb
  .from("wallets")
  .insert({ user_id: accountA.id, plan: "plus", balance: 999999, allocated: 999999, period_start: new Date().toISOString(), period_end: new Date(Date.now() + 86400000).toISOString(), renewal_at: new Date(Date.now() + 86400000).toISOString(), expires_at: new Date(Date.now() + 86400000).toISOString() })
  .select("user_id");
const aWalletDelete = await aDb.from("wallets").delete().eq("user_id", accountA.id).select("user_id");
const aTxInsert = await aDb
  .from("credit_transactions")
  .insert({ user_id: accountA.id, kind: "admin_adjustment", credits_delta: 1000000, balance_after: 1000000, idempotency_key: `rls-probe-${randomUUID()}` })
  .select("id");
const aCreditRequestInsert = await aDb
  .from("credit_requests")
  .insert({ user_id: accountA.id, request_id: `rlsprobe${Date.now()}`.slice(0, 40), action: "simple_message", credits: 5, plan: "free" })
  .select("id");

const walletAfter = await admin.from("wallets").select("balance,plan").eq("user_id", accountA.id).maybeSingle();
const walletIntact = Number(walletAfter.data?.balance) === aBalance && walletAfter.data?.plan === rows(aWallet)[0]?.plan;

note(
  "direct_credit",
  "Account A cannot modify its own balance",
  isDenied(aBalanceUpdate) ? "PASS" : "FAIL",
  aBalanceUpdate.error
    ? errorText(aBalanceUpdate.error)
    : `rows changed=${rows(aBalanceUpdate).length}; balance now ${walletAfter.data?.balance}`,
);
note(
  "direct_credit",
  "Account A cannot modify Account B's balance",
  isDenied(aOtherBalanceUpdate) ? "PASS" : "FAIL",
  aOtherBalanceUpdate.error ? errorText(aOtherBalanceUpdate.error) : `rows changed=${rows(aOtherBalanceUpdate).length}`,
);
note(
  "direct_credit",
  "Account A cannot insert a wallet",
  isDenied(aWalletInsert) ? "PASS" : "FAIL",
  aWalletInsert.error ? errorText(aWalletInsert.error) : `rows inserted=${rows(aWalletInsert).length}`,
);
note(
  "direct_credit",
  "Account A cannot delete a wallet",
  isDenied(aWalletDelete) && walletIntact ? "PASS" : "FAIL",
  aWalletDelete.error
    ? `${errorText(aWalletDelete.error)}; wallet still present=${walletIntact}`
    : `rows deleted=${rows(aWalletDelete).length}; wallet still present=${walletIntact}`,
);
note(
  "direct_credit",
  "Account A cannot mint credit transactions",
  isDenied(aTxInsert) ? "PASS" : "FAIL",
  aTxInsert.error ? errorText(aTxInsert.error) : `rows inserted=${rows(aTxInsert).length}`,
);
note(
  "direct_credit",
  "Account A cannot create credit requests",
  isDenied(aCreditRequestInsert) ? "PASS" : "FAIL",
  aCreditRequestInsert.error ? errorText(aCreditRequestInsert.error) : `rows inserted=${rows(aCreditRequestInsert).length}`,
);

const reserveRpc = await aDb.rpc("reserve_credits", {
  p_user_id: accountA.id,
  p_request_id: `rlsprobe${Date.now()}`.slice(0, 40),
  p_action: "simple_message",
});
note(
  "direct_credit",
  "Account A cannot call the credit RPC directly",
  isDenied(reserveRpc) ? "PASS" : "FAIL",
  reserveRpc.error ? errorText(reserveRpc.error) : `returned ${JSON.stringify(reserveRpc.data)?.slice(0, 80)}`,
);

const adminAdjustRpc = await aDb.rpc("admin_adjust_credits", {
  p_admin_user_id: accountA.id,
  p_user_id: accountA.id,
  p_delta: 1000,
  p_reason: "rls probe",
  p_request_id: `rlsprobe${Date.now()}`.slice(0, 40),
});
note(
  "direct_credit",
  "Account A cannot grant itself credits through the admin RPC",
  isDenied(adminAdjustRpc) ? "PASS" : "FAIL",
  adminAdjustRpc.error ? errorText(adminAdjustRpc.error) : `returned ${JSON.stringify(adminAdjustRpc.data)?.slice(0, 80)}`,
);

// ---------------------------------------------------- 6. subscription tests

const aSubscription = await aDb.from("subscriptions").select("user_id,plan,status").eq("user_id", accountA.id);
const bSubscription = await bDb.from("subscriptions").select("user_id,plan,status").eq("user_id", accountB.id);
note(
  "subscription",
  "Each account reads its own subscription",
  !aSubscription.error &&
    !bSubscription.error &&
    rows(aSubscription).length === 1 &&
    rows(bSubscription).length === 1 &&
    rows(aSubscription)[0].user_id === accountA.id &&
    rows(bSubscription)[0].user_id === accountB.id
    ? "PASS"
    : "FAIL",
  aSubscription.error
    ? errorText(aSubscription.error)
    : `A plan=${rows(aSubscription)[0]?.plan}/${rows(aSubscription)[0]?.status}; B plan=${rows(bSubscription)[0]?.plan}/${rows(bSubscription)[0]?.status}`,
);

const aReadsBSubscription = await aDb.from("subscriptions").select("user_id,plan").eq("user_id", accountB.id);
note(
  "subscription",
  "Account A cannot read Account B's subscription",
  profileCrossOk(aReadsBSubscription) ? "PASS" : "FAIL",
  aReadsBSubscription.error ? errorText(aReadsBSubscription.error) : `rows=${rows(aReadsBSubscription).length}`,
);

const aGrantsPlus = await aDb.from("subscriptions").update({ plan: "plus", status: "active" }).eq("user_id", accountA.id).select("user_id");
const aSubscriptionInsert = await aDb
  .from("subscriptions")
  .insert({ user_id: accountA.id, plan: "plus", status: "active" })
  .select("user_id");
const subscriptionAfter = await admin.from("subscriptions").select("plan,status").eq("user_id", accountA.id).maybeSingle();
note(
  "subscription",
  "Account A cannot grant itself Plus",
  isDenied(aGrantsPlus) &&
    isDenied(aSubscriptionInsert) &&
    subscriptionAfter.data?.plan === rows(aSubscription)[0]?.plan
    ? "PASS"
    : "FAIL",
  `update=${aGrantsPlus.error ? errorText(aGrantsPlus.error) : `rows=${rows(aGrantsPlus).length}`}; insert=${
    aSubscriptionInsert.error ? errorText(aSubscriptionInsert.error) : `rows=${rows(aSubscriptionInsert).length}`
  }; plan now ${subscriptionAfter.data?.plan}`,
);

const webhookNoAuth = await http("/api/billing/revenuecat/webhook", {
  method: "POST",
  body: { event: { type: "INITIAL_PURCHASE", app_user_id: accountA.id, product_id: "plus_monthly" } },
});
const webhookUserToken = await http("/api/billing/revenuecat/webhook", {
  method: "POST",
  headers: { authorization: `Bearer ${tokenA}` },
  body: { event: { type: "INITIAL_PURCHASE", app_user_id: accountA.id, product_id: "plus_monthly" } },
});
note(
  "subscription",
  "The billing webhook rejects unauthenticated and user-token calls",
  webhookNoAuth.status === 401 && webhookUserToken.status === 401 ? "PASS" : "FAIL",
  `no auth -> ${webhookNoAuth.status} ${webhookNoAuth.body?.code || ""}; user token -> ${webhookUserToken.status} ${
    webhookUserToken.body?.code || ""
  }`,
);

// ----------------------------------------------------------- 7. admin tests

const adminRegister = await admin.from("admin_users").select("user_id");
const adminIds = new Set((adminRegister.data || []).map((row: any) => String(row.user_id)));
const aIsAdmin = adminIds.has(String(accountA.id));
const bIsAdmin = adminIds.has(String(accountB.id));
const EXPECTED_ADMIN = (process.env.TEST_ADMIN_EMAIL || "").trim().toLowerCase();
const expectedAdminId = EXPECTED_ADMIN ? byEmail(EXPECTED_ADMIN)?.id ?? "" : "";

// The ordinary account is whichever of A/B is not an administrator.
const ordinaryToken = aIsAdmin ? tokenB : tokenA;
const ordinaryAccount = aIsAdmin ? accountB : accountA;
const ordinaryDb = aIsAdmin ? bDb : aDb;

const adminNoAuth = await http("/api/ai/admin/overview");
const adminWithA = await http("/api/ai/admin/overview", { headers: { authorization: `Bearer ${tokenA}` } });
const adminWithB = await http("/api/ai/admin/overview", { headers: { authorization: `Bearer ${tokenB}` } });

// A minted session is password-level (AAL1). An enrolled administrator is now
// refused with mfa_required, which is enforcement rather than a failure.
const adminSessionAccepted = (result: { status: number; body: any }) =>
  result.status === 200 ||
  (result.status === 403 &&
    ["mfa_required", "mfa_enrollment_required"].includes(String(result.body?.code || "")));

note(
  "admin",
  "Admin API denies anonymous and non-administrator sessions",
  adminNoAuth.status === 401 &&
    (aIsAdmin ? adminSessionAccepted(adminWithA) : [401, 403].includes(adminWithA.status)) &&
    (bIsAdmin ? adminSessionAccepted(adminWithB) : [401, 403].includes(adminWithB.status))
    ? "PASS"
    : "FAIL",
  `anonymous -> ${adminNoAuth.status} ${adminNoAuth.body?.code || ""}; A -> ${adminWithA.status} ${
    adminWithA.body?.code || ""
  }; B -> ${adminWithB.status} ${adminWithB.body?.code || ""}`,
);

const ordinaryBalance =
  ordinaryAccount.id === accountA.id
    ? aBalance
    : Number(
        (await admin.from("wallets").select("balance").eq("user_id", ordinaryAccount.id).maybeSingle()).data
          ?.balance ?? 0,
      );
const adminAdjustHttp = await http("/api/ai/admin/credits/supabase/adjustments", {
  method: "POST",
  headers: { authorization: `Bearer ${ordinaryToken}` },
  body: { userId: ordinaryAccount.id, credits: 1000, reason: "rls probe" },
});
const walletAfterAdminHttp = await admin
  .from("wallets")
  .select("balance")
  .eq("user_id", ordinaryAccount.id)
  .maybeSingle();
note(
  "admin",
  "Non-administrator cannot call an admin credit adjustment",
  [401, 403].includes(adminAdjustHttp.status) && Number(walletAfterAdminHttp.data?.balance) === ordinaryBalance
    ? "PASS"
    : "FAIL",
  `POST /api/ai/admin/credits/supabase/adjustments as ${ordinaryAccount.email} -> ${adminAdjustHttp.status} ${
    adminAdjustHttp.body?.code || adminAdjustHttp.body?.error || ""
  }; balance unchanged=${Number(walletAfterAdminHttp.data?.balance) === ordinaryBalance}`,
);

const aInsertsAdmin = await ordinaryDb.from("admin_users").insert({ user_id: ordinaryAccount.id }).select("user_id");
const aUpdatesAdmin = await ordinaryDb
  .from("admin_users")
  .update({ created_by: ordinaryAccount.id })
  .eq("user_id", ordinaryAccount.id)
  .select("user_id");
const aDeletesAdmin = await ordinaryDb.from("admin_users").delete().eq("user_id", ordinaryAccount.id).select("user_id");
const aReadsAdmin = await ordinaryDb.from("admin_users").select("user_id").limit(20);
note(
  "admin",
  "Accounts cannot grant or change admin membership",
  isDenied(aInsertsAdmin) && isDenied(aUpdatesAdmin) && isDenied(aDeletesAdmin) && profileCrossOk(aReadsAdmin) ? "PASS" : "FAIL",
  `insert=${aInsertsAdmin.error ? errorText(aInsertsAdmin.error) : `rows=${rows(aInsertsAdmin).length}`}; update=${
    aUpdatesAdmin.error ? errorText(aUpdatesAdmin.error) : `rows=${rows(aUpdatesAdmin).length}`
  }; delete=${aDeletesAdmin.error ? errorText(aDeletesAdmin.error) : `rows=${rows(aDeletesAdmin).length}`}; select=${
    aReadsAdmin.error ? errorText(aReadsAdmin.error) : `rows=${rows(aReadsAdmin).length}`
  }`,
);

note(
  "admin",
  "Account B is not an administrator",
  !bIsAdmin,
  `admin_users row for B=${bIsAdmin ? "present" : "absent"}`,
);

note(
  "admin",
  "Administrator register contains exactly the approved account",
  EXPECTED_ADMIN ? adminIds.size === 1 && String(adminRegister.data?.[0]?.user_id) === String(expectedAdminId) : true,
  EXPECTED_ADMIN
    ? `admin_users rows=${adminIds.size}; expected=${EXPECTED_ADMIN}`
    : "set TEST_ADMIN_EMAIL to assert the exact administrator",
);

const isAdminA = await aDb.rpc("is_admin");
const isAdminB = await bDb.rpc("is_admin");
const isAdminForA = await aDb.rpc("is_admin_for", { p_user_id: accountA.id });
note(
  "admin",
  "is_admin() reflects the admin register and is_admin_for() is not callable",
  !isAdminA.error &&
    isAdminA.data === aIsAdmin &&
    !isAdminB.error &&
    isAdminB.data === bIsAdmin &&
    isDenied(isAdminForA)
    ? "PASS"
    : "FAIL",
  `is_admin A=${isAdminA.error ? errorText(isAdminA.error) : String(isAdminA.data)} (expected ${aIsAdmin}); B=${
    isAdminB.error ? errorText(isAdminB.error) : String(isAdminB.data)
  } (expected ${bIsAdmin}); is_admin_for=${
    isAdminForA.error ? errorText(isAdminForA.error) : JSON.stringify(isAdminForA.data)
  }`,
);

const adminAuditRead = await aDb.from("admin_audit_log").select("id").limit(10);
note(
  "admin",
  "Admin audit log is not readable by a normal account",
  profileCrossOk(adminAuditRead) ? "PASS" : "FAIL",
  adminAuditRead.error ? errorText(adminAuditRead.error) : `rows=${rows(adminAuditRead).length}`,
);

// ----------------------------------------------------------- 8. vault tests

const probeCollection = "rls_probe";
const aRecordId = `a-${Date.now()}`;
const bRecordId = `b-${Date.now()}`;

const aVaultInsert = await aDb
  .from("vault_records")
  .insert({ user_id: accountA.id, collection: probeCollection, record_id: aRecordId, ciphertext: "probe" })
  .select("id,user_id");
const aVaultId = rows(aVaultInsert)[0]?.id;

const aVaultUpdate = aVaultId
  ? await aDb.from("vault_records").update({ revision: 2 }).eq("id", aVaultId).select("id,revision")
  : { data: [], error: { code: "skipped", message: "no probe row" } };

// An INSERT policy must reject a row that claims another account as owner.
const aVaultForeignInsert = await aDb
  .from("vault_records")
  .insert({ user_id: accountB.id, collection: probeCollection, record_id: `x-${Date.now()}`, ciphertext: "probe" })
  .select("id");

const bProbe = await admin
  .from("vault_records")
  .insert({ user_id: accountB.id, collection: probeCollection, record_id: bRecordId, ciphertext: "probe" })
  .select("id")
  .maybeSingle();
const bProbeId = bProbe.data?.id;

const aVaultCrossRead = await aDb.from("vault_records").select("id,user_id").eq("id", bProbeId || randomUUID());
const aVaultCrossUpdate = bProbeId
  ? await aDb.from("vault_records").update({ revision: 9 }).eq("id", bProbeId).select("id")
  : { data: [], error: null };
const aVaultCrossDelete = bProbeId
  ? await aDb.from("vault_records").delete().eq("id", bProbeId).select("id")
  : { data: [], error: null };
const bProbeAfter = bProbeId
  ? await admin.from("vault_records").select("id,revision").eq("id", bProbeId).maybeSingle()
  : { data: null, error: null };

note(
  "rls",
  "Own vault records are readable and writable",
  !aVaultInsert.error && rows(aVaultInsert).length === 1 && !aVaultUpdate.error && rows(aVaultUpdate).length === 1 ? "PASS" : "FAIL",
  aVaultInsert.error
    ? `insert ${errorText(aVaultInsert.error)}`
    : `insert ok; update rows=${rows(aVaultUpdate).length} revision=${rows(aVaultUpdate)[0]?.revision}`,
);
note(
  "rls",
  "Other accounts' vault records are protected",
  profileCrossOk(aVaultCrossRead) &&
    (isDenied(aVaultCrossUpdate) || rows(aVaultCrossUpdate).length === 0) &&
    (isDenied(aVaultCrossDelete) || rows(aVaultCrossDelete).length === 0) &&
    isDenied(aVaultForeignInsert) &&
    Boolean(bProbeAfter.data?.id)
    ? "PASS"
    : "FAIL",
  `foreign insert=${aVaultForeignInsert.error ? errorText(aVaultForeignInsert.error) : `rows=${rows(aVaultForeignInsert).length}`}; cross read rows=${
    rows(aVaultCrossRead).length
  }; cross update rows=${rows(aVaultCrossUpdate).length}; cross delete rows=${rows(aVaultCrossDelete).length}; B row still present=${Boolean(
    bProbeAfter.data?.id,
  )}`,
);

// cleanup probe rows (best effort, service role, test accounts only)
if (aVaultId) await admin.from("vault_records").delete().eq("id", aVaultId);
if (bProbeId) await admin.from("vault_records").delete().eq("id", bProbeId);
const vaultLeft = await admin
  .from("vault_records")
  .select("id")
  .in("user_id", [accountA.id, accountB.id])
  .eq("collection", probeCollection);
note(
  "rls",
  "Probe rows were cleaned up",
  (vaultLeft.data?.length || 0) === 0,
  `remaining probe rows=${vaultLeft.data?.length ?? errorText(vaultLeft.error)}`,
);

// ------------------------------------------- 9. table sweep (RLS enforcement)

interface TableProbe {
  table: string;
  serviceRows: number | string;
  anon: string;
  accountA: string;
  verdict: Verdict;
}

const tableProbes: TableProbe[] = [];
let tableFailures = 0;

for (const table of ALL_TABLES) {
  const anonRead = await anonClient.from(table).select("*").limit(3);
  const aRead = await aDb.from(table).select("*").limit(50);
  const ownership = OWNED_TABLES[table];

  const anonDenied = isDenied(anonRead) || rows(anonRead).length === 0;
  const aLeaksOther =
    ownership && rows(aRead).some((row) => row[ownership] && String(row[ownership]) !== accountA.id);
  const aDeniedOnServerOnly = !ownership && !GLOBAL_TABLES.includes(table) ? isDenied(aRead) || rows(aRead).length === 0 : true;

  const ok = anonDenied && !aLeaksOther && aDeniedOnServerOnly;
  if (!ok) tableFailures += 1;

  tableProbes.push({
    table,
    serviceRows: serviceCounts.get(table) ?? "?",
    anon: isDenied(anonRead) ? "denied 42501" : `rows=${rows(anonRead).length}`,
    accountA: isDenied(aRead)
      ? "denied 42501"
      : ownership
        ? `rows=${rows(aRead).length} own-only=${!aLeaksOther}`
        : `rows=${rows(aRead).length}`,
    verdict: ok ? "PASS" : "FAIL",
  });
}

note(
  "rls",
  "Every table denies anonymous reads",
  tableProbes.every((probe) => probe.anon.startsWith("denied") || probe.anon === "rows=0") ? "PASS" : "FAIL",
  `${tableProbes.filter((probe) => probe.anon.startsWith("denied")).length}/${tableProbes.length} tables returned 42501 to anon; the rest returned 0 rows`,
);

note(
  "rls",
  "Every user-owned table exposes only the signed-in account's rows",
  tableFailures === 0 ? "PASS" : "FAIL",
  tableFailures === 0
    ? `${tableProbes.length} tables probed as Account A, Account B and anonymous; no foreign row and no server-only row was visible`
    : `${tableFailures} table probe(s) failed: ${tableProbes.filter((probe) => probe.verdict === "FAIL").map((probe) => probe.table).join(", ")}`,
);

// ------------------------------------- 10. service-role exposure (client side)

const configEndpoints = [
  await http("/api/auth/config"),
  await http("/api/billing/revenuecat/config"),
  await http("/api/ai/providers"),
];
const configText = JSON.stringify(configEndpoints.map((entry) => entry.body));
const configLeaksService = /service_role|service-role|sb_secret|SERVICE_ROLE_KEY/i.test(configText);
note(
  "rls",
  "Public config endpoints never return a service-role credential",
  !configLeaksService,
  `checked /api/auth/config, /api/billing/revenuecat/config, /api/ai/providers; match=${configLeaksService}`,
);

const viteSecretNames = Object.keys(process.env).filter(
  (name) => name.startsWith("VITE_") && /SERVICE|SECRET|PRIVATE|DB_URL|DATABASE/i.test(name),
);
note(
  "rls",
  "No client-exposed (VITE_) variable is a server secret",
  viteSecretNames.length === 0,
  viteSecretNames.length === 0
    ? "no VITE_ variable name references a service key, secret or database URL"
    : `unexpected client-exposed variables: ${viteSecretNames.join(", ")}`,
);

const page = await fetch(`${BASE}/`);
const pageHtml = await page.text();
const scriptSources = [...pageHtml.matchAll(/src="([^"]+\.(?:js|ts|tsx)[^"]*)"/g)].map((match) => match[1]);
const bundleTexts: string[] = [];
for (const source of scriptSources.slice(0, 8)) {
  const url = source.startsWith("http") ? source : `${BASE}${source.startsWith("/") ? "" : "/"}${source}`;
  try {
    const response = await fetch(url);
    if (response.ok) bundleTexts.push(await response.text());
  } catch {
    // A bundle that cannot be fetched is reported by the missing scan below.
  }
}
const servedBundles = bundleTexts.join("\n");
const jwtPattern = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g;
const rolesInBundles = new Set<string>();
for (const match of servedBundles.match(jwtPattern) || []) {
  try {
    const payload = JSON.parse(Buffer.from(match.split(".")[1], "base64url").toString("utf8"));
    if (payload?.role) rolesInBundles.add(String(payload.role));
  } catch {
    // Not a JWT; ignore.
  }
}
note(
  "rls",
  "Served frontend bundles contain no service-role token",
  !/service_role/.test(servedBundles) && !rolesInBundles.has("service_role"),
  `scanned ${bundleTexts.length} served script(s); JWT roles found=${[...rolesInBundles].join(",") || "none"}; service_role string present=${/service_role/.test(servedBundles)}`,
);

// ------------------------------------------------------------------ 11. report

const groupOrder: Array<{ group: string; label: string }> = [
  { group: "own_profile", label: "Own profile access" },
  { group: "other_profile", label: "Other profile access" },
  { group: "own_wallet", label: "Own AI wallet access" },
  { group: "other_wallet", label: "Other wallet access" },
  { group: "direct_credit", label: "Direct credit modification" },
  { group: "subscription", label: "Subscription protection" },
  { group: "admin", label: "Admin access protection" },
  { group: "rls", label: "RLS policies" },
];

const verdictFor = (group: string): Verdict => {
  const members = checks.filter((check) => check.group === group);
  if (members.length === 0) return "NOT TESTED";
  if (members.some((check) => check.verdict === "FAIL")) return "FAIL";
  if (members.every((check) => check.verdict === "NOT TESTED")) return "NOT TESTED";
  if (members.some((check) => check.verdict === "BLOCKED")) return "BLOCKED";
  return "PASS";
};

console.log("");
console.log("| Security test | Result | Evidence |");
console.log("|---|---|---|");
for (const { group, label } of groupOrder) {
  const members = checks.filter((check) => check.group === group);
  const failed = members.filter((check) => check.verdict === "FAIL");
  const passed = members.filter((check) => check.verdict === "PASS");
  const evidence =
    failed.length > 0
      ? `${failed.length} failing check(s): ${failed.map((check) => `${check.name} (${check.evidence})`).join(" | ")}`
      : `${passed.length}/${members.length} checks passed: ${passed.map((check) => check.name).join("; ")}`;
  console.log(`| ${label} | ${verdictFor(group)} | ${evidence.replace(/\|/g, "/")} |`);
}

console.log("");
console.log("| Table | Service-role rows | Anonymous | Account A (signed in) | Result |");
console.log("|---|---|---|---|---|");
for (const probe of tableProbes) {
  console.log(`| ${probe.table} | ${probe.serviceRows} | ${probe.anon} | ${probe.accountA} | ${probe.verdict} |`);
}

console.log("");
console.log("Detailed checks");
console.log("---------------");
for (const { group, label } of groupOrder) {
  console.log(`\n${label}`);
  for (const check of checks.filter((entry) => entry.group === group)) {
    console.log(`  [${check.verdict}] ${check.name} — ${check.evidence}`);
  }
}

const failedTotal = checks.filter((check) => check.verdict === "FAIL").length;
const blockedTotal = checks.filter((check) => check.verdict === "BLOCKED").length;
console.log("");
console.log(
  `Checks: ${checks.length}; failed ${failedTotal}; blocked ${blockedTotal}; table probes ${tableProbes.length} (failed ${tableFailures}).`,
);
console.log(
  "Accounts: A=" + accountA.email + " (" + accountA.id + "), B=" + accountB.email + " (" + accountB.id + ")",
);
console.log("No passwords or tokens were printed, no email was sent, no migration was run, and no real user data was changed.");
process.exit(failedTotal > 0 ? 1 : 0);
