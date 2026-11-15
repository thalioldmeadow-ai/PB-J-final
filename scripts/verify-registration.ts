/**
 * Registration lifecycle verification against the hosted Supabase project.
 *
 * Creates exactly ONE disposable account through this app's own
 * `/api/auth/register` route, then inspects the hosted rows with the service
 * role and attempts to tamper with them using a real user session. The account
 * is deleted at the end and the cascade is checked.
 *
 * It never touches an existing account, never sends an administrator action and
 * prints no tokens or keys.
 *
 * Run: npx tsx scripts/verify-registration.ts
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
const EMAIL = `pbj.stage7.${Date.now().toString(36)}.${randomBytes(3).toString("hex")}@example.com`;
const PASSWORD = `pbj-${randomBytes(12).toString("hex")}`;

const admin = getSupabaseAdminClient();

interface Check {
  name: string;
  verdict: "PASS" | "FAIL" | "NOT TESTED";
  evidence: string;
}
const checks: Check[] = [];
const record = (name: string, ok: boolean | null, evidence: string) =>
  checks.push({ name, verdict: ok === null ? "NOT TESTED" : ok ? "PASS" : "FAIL", evidence });

const register = async (password: string, extra: Record<string, unknown> = {}) => {
  const response = await fetch(`${BASE}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Stage Seven Fixture",
      email: EMAIL,
      password,
      acceptedTerms: true,
      ...extra,
    }),
  });
  let body: any = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, body };
};

const countRows = async (table: string, userId: string) => {
  const { count, error } = await admin
    .from(table)
    .select("*", { count: "exact", head: true })
    .eq("user_id", userId);
  return { count: error ? null : count ?? 0, error: error?.message };
};

const findUser = async (): Promise<string | null> => {
  let page = 1;
  for (;;) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw new Error(`listUsers: ${error.message}`);
    const match = data.users.find((user) => user.email?.toLowerCase() === EMAIL);
    if (match) return match.id;
    if (data.users.length < 200) return null;
    page += 1;
  }
};

let userId: string | null = null;

try {
  // --- registration ------------------------------------------------------
  const first = await register(PASSWORD, {
    // Fields the browser must not be able to set.
    plan: "plus",
    credits: 999_999,
    balance: 999_999,
    subscriptionStatus: "active",
  });
  record(
    "A new account registers through Supabase Auth",
    first.status === 201 || first.status === 202,
    `HTTP ${first.status}${first.body?.code ? ` ${first.body.code}` : ""}`,
  );

  userId = await findUser();
  record("Supabase Auth holds exactly one user for the address", Boolean(userId), userId ? "one user" : "no user");

  if (!userId) throw new Error("registration did not create a hosted user");

  const profiles = await admin
    .from("profiles")
    .select("id,display_name", { count: "exact" })
    .eq("id", userId);
  record(
    "Exactly one profile row exists",
    !profiles.error && profiles.count === 1 && profiles.data?.[0]?.id === userId,
    profiles.error?.message || `${profiles.count ?? 0} profile row(s)`,
  );

  const wallets = await admin
    .from("wallets")
    .select("plan,balance,allocated,period_credits_used,subscription_status", { count: "exact" })
    .eq("user_id", userId);
  const wallet = wallets.data?.[0];
  record(
    "Exactly one wallet row exists",
    !wallets.error && wallets.count === 1,
    wallets.error?.message || `${wallets.count ?? 0} wallet row(s)`,
  );
  record(
    "The wallet is Free with the seeded starting allocation",
    Number(wallet?.balance) === 100 && Number(wallet?.allocated) === 100 && wallet?.plan === "free",
    wallet ? `plan=${wallet.plan} balance=${wallet.balance} allocated=${wallet.allocated}` : "no wallet",
  );
  record(
    "Browser-supplied plan, credit and balance fields were ignored",
    wallet?.plan === "free" && Number(wallet?.balance) === 100,
    wallet ? `${wallet.plan}/${wallet.balance}` : "no wallet",
  );

  const subscriptions = await admin
    .from("subscriptions")
    .select("plan,status,environment", { count: "exact" })
    .eq("user_id", userId);
  const subscription = subscriptions.data?.[0];
  record(
    "Exactly one Free subscription row exists",
    !subscriptions.error && subscriptions.count === 1 && subscription?.plan === "free"
      && subscription?.status === "active" && subscription?.environment === "SANDBOX",
    subscriptions.error?.message
      || `${subscriptions.count ?? 0} row(s) ${subscription ? `${subscription.plan}/${subscription.status}/${subscription.environment}` : ""}`,
  );

  const transactions = await countRows("credit_transactions", userId);
  record(
    "No unearned credit transaction was written at signup",
    transactions.count === 0,
    transactions.error || `${transactions.count} transaction row(s)`,
  );

  // --- duplicate registration --------------------------------------------
  const duplicate = await register(`${PASSWORD}-different`);
  const afterDuplicate = await countRows("wallets", userId);
  const duplicateProfiles = await admin
    .from("profiles")
    .select("id", { count: "exact", head: true })
    .eq("id", userId);
  record(
    "A duplicate registration is non-enumerating",
    duplicate.status === 202 || duplicate.status === 201,
    `HTTP ${duplicate.status}${duplicate.body?.code ? ` ${duplicate.body.code}` : ""}`,
  );
  record(
    "A duplicate registration creates no second profile, wallet or allocation",
    afterDuplicate.count === 1 && duplicateProfiles.count === 1
      && Number((await admin.from("wallets").select("balance").eq("user_id", userId)).data?.[0]?.balance) === 100,
    `wallets=${afterDuplicate.count} profiles=${duplicateProfiles.count}`,
  );

  // --- app session: login, identity, logout -------------------------------
  const appLogin = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  const loginCookie = appLogin.headers.get("set-cookie") || "";
  const sessionCookie = loginCookie.split(";")[0];
  record(
    "The app issues an encrypted HttpOnly session cookie",
    appLogin.status === 200 && /HttpOnly/i.test(loginCookie) && /SameSite=Strict/i.test(loginCookie),
    `HTTP ${appLogin.status}${/HttpOnly/i.test(loginCookie) ? " HttpOnly" : ""}${/SameSite=Strict/i.test(loginCookie) ? " SameSite=Strict" : ""}`,
  );

  const meResponse = await fetch(`${BASE}/api/auth/me`, { headers: { cookie: sessionCookie } });
  const me = await meResponse.json().catch(() => null);
  record(
    "The hosted session identifies the same user",
    meResponse.status === 200 && me?.user?.id === userId,
    `HTTP ${meResponse.status}`,
  );

  const logout = await fetch(`${BASE}/api/auth/logout`, {
    method: "POST",
    headers: { cookie: sessionCookie },
  });
  record("Logout succeeds", logout.status === 200, `HTTP ${logout.status}`);

  const afterLogout = await fetch(`${BASE}/api/auth/me`, { headers: { cookie: sessionCookie } });
  record(
    "A logged-out session is rejected",
    afterLogout.status === 401,
    `HTTP ${afterLogout.status}`,
  );

  // --- self-service manipulation attempts --------------------------------
  const userClient = createClient(SUPABASE_URL, ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const signIn = await userClient.auth.signInWithPassword({ email: EMAIL, password: PASSWORD });
  record(
    "The new account can sign in with its password",
    !signIn.error && Boolean(signIn.data.user),
    signIn.error?.message || "session issued",
  );
  record(
    "Supabase reports the account as email-confirmed",
    Boolean(signIn.data.user?.email_confirmed_at),
    signIn.data.user?.email_confirmed_at ? "confirmed" : "not confirmed",
  );

  const walletUpdate = await userClient
    .from("wallets")
    .update({ balance: 999_999, plan: "plus" })
    .eq("user_id", userId)
    .select("balance");
  record(
    "A user session cannot raise its own balance or change its plan",
    Boolean(walletUpdate.error) || (walletUpdate.data?.length ?? 0) === 0,
    walletUpdate.error?.code || `${walletUpdate.data?.length ?? 0} row(s) changed`,
  );

  const subscriptionInsert = await userClient
    .from("subscriptions")
    .insert({ user_id: userId, plan: "plus", status: "active", environment: "PRODUCTION" });
  record(
    "A user session cannot insert or replace its subscription",
    Boolean(subscriptionInsert.error),
    subscriptionInsert.error?.code || "insert accepted",
  );

  const grantRpc = await (userClient as any).rpc("create_profile_and_wallet", {
    p_user_id: userId,
    p_display_name: "Tampered",
    p_age_band: null,
  });
  record(
    "A user session cannot call the account-initialisation function",
    Boolean(grantRpc.error),
    grantRpc.error?.code || "call accepted",
  );

  const walletAfter = await admin
    .from("wallets")
    .select("plan,balance")
    .eq("user_id", userId)
    .single();
  record(
    "The wallet is unchanged after every manipulation attempt",
    walletAfter.data?.plan === "free" && Number(walletAfter.data?.balance) === 100,
    walletAfter.data ? `${walletAfter.data.plan}/${walletAfter.data.balance}` : "wallet missing",
  );
} catch (error) {
  record("Verification run", false, (error as Error).message);
} finally {
  // --- cleanup -----------------------------------------------------------
  if (userId) {
    const { error } = await admin.auth.admin.deleteUser(userId);
    record("The disposable account is deleted", !error, error?.message || "deleted");
    const profiles = await admin
      .from("profiles")
      .select("id", { count: "exact", head: true })
      .eq("id", userId);
    const wallets = await admin
      .from("wallets")
      .select("user_id", { count: "exact", head: true })
      .eq("user_id", userId);
    const subscriptions = await admin
      .from("subscriptions")
      .select("user_id", { count: "exact", head: true })
      .eq("user_id", userId);
    record(
      "Deletion cascades through profile, wallet and subscription",
      profiles.count === 0 && wallets.count === 0 && subscriptions.count === 0,
      `profiles=${profiles.count} wallets=${wallets.count} subscriptions=${subscriptions.count}`,
    );
  }
}

const failed = checks.filter((check) => check.verdict === "FAIL").length;
console.log("");
console.log("| Check | Verdict | Evidence |");
console.log("|---|---|---|");
for (const check of checks) {
  console.log(`| ${check.name} | ${check.verdict} | ${check.evidence} |`);
}
console.log("");
console.log(`Fixture: ${EMAIL} (deleted at the end of the run)`);
console.log(`PASS ${checks.length - failed} / ${checks.length}`);
if (failed > 0) {
  console.error(`REGISTRATION_VERIFICATION_FAILED (${failed})`);
  process.exitCode = 1;
} else {
  console.log("REGISTRATION_VERIFICATION_OK");
}
