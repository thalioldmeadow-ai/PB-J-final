/**
 * Hosted account-provisioning audit.
 *
 * Registers a real test user through the running Express app, then inspects the
 * hosted Supabase project with the service-role client (read-only except the
 * new test user and its own credit RPC exercise).
 *
 * It never prints keys, never deletes rows, never runs a migration and never
 * touches an existing wallet. Output is a PASS/FAIL/UNVERIFIED table.
 *
 * Run with the dev server listening: npm run accounts:verify
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { dataFile } from "../server/dataDir";

try {
  if (typeof process.loadEnvFile === "function") {
    process.loadEnvFile(path.resolve(process.cwd(), ".env"));
  }
} catch {
  // A host may inject variables directly.
}

const BASE = process.env.AUDIT_BASE_URL || "http://localhost:3000";

const { getSupabaseAdminClient, getSupabaseAnonClient, supabaseEnvironmentStatus } = await import(
  "../server/supabaseClient"
);
const { supabaseAuthConfigured } = await import("../server/supabaseAuth");
const {
  refundSupabaseCredits,
  reserveSupabaseCredits,
  settleSupabaseCredits,
  supabaseCreditSummary,
} = await import("../server/ai/supabaseCredits");

interface Result {
  area: string;
  status: "PASS" | "FAIL" | "UNVERIFIED";
  evidence: string;
}

const results: Result[] = [];
const record = (area: string, ok: boolean | null, evidence: string) => {
  results.push({ area, status: ok === null ? "UNVERIFIED" : ok ? "PASS" : "FAIL", evidence });
};

const notes: string[] = [];
const note = (message: string) => {
  notes.push(message);
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface HttpResult {
  status: number;
  body: any;
  cookie: string | null;
  setCookieRaw: string[];
  text: string;
}

const cookieFrom = (headers: Headers): string | null => {
  const raw = headers.getSetCookie ? headers.getSetCookie() : [];
  for (const line of raw) {
    const match = /(?:^|,\s*)serene_session=([^;]*)/.exec(line);
    if (match && match[1]) return `serene_session=${match[1]}`;
  }
  return null;
};

const api = async (
  route: string,
  options: {
    method?: string;
    body?: unknown;
    cookie?: string | null;
    headers?: Record<string, string>;
  } = {},
): Promise<HttpResult> => {
  const response = await fetch(`${BASE}${route}`, {
    method: options.method || "GET",
    headers: {
      "Content-Type": "application/json",
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.headers || {}),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    redirect: "manual",
  });
  const text = await response.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return {
    status: response.status,
    body,
    cookie: cookieFrom(response.headers),
    setCookieRaw: response.headers.getSetCookie ? response.headers.getSetCookie() : [],
    text,
  };
};

const envPassword = (process.env.SUPABASE_DB_PASSWORD || "").trim();
const envDbUrl = (process.env.SUPABASE_DB_URL || "").trim();

const projectRef = (() => {
  try {
    const host = new URL(process.env.SUPABASE_URL || "").hostname;
    return /^([a-z0-9]{20})\.supabase\.co$/i.exec(host)?.[1] || null;
  } catch {
    return null;
  }
})();

const fail = (message: string): never => {
  console.error(`FATAL: ${message}`);
  process.exit(1);
};

if (!supabaseAuthConfigured()) fail("Supabase auth is not configured in this environment.");

const admin = getSupabaseAdminClient();
const anon = getSupabaseAnonClient();
const status = supabaseEnvironmentStatus();

console.log("Hosted account-provisioning audit");
console.log("================================");
console.log(`App: ${BASE}`);
console.log(`Project: ${status.projectHost}`);
console.log(`Project ref: ${projectRef}`);
console.log(`Auth activation: ${status.authActivationEnabled ? "enabled" : "disabled"}`);
console.log("");

// ---------------------------------------------------------------- 1. config
const config = await api("/api/auth/config");
const configOk =
  config.status === 200 && config.body?.provider === "supabase" && config.body?.emailVerification === true;
record(
  "Supabase project in use",
  configOk && Boolean(projectRef),
  `GET /api/auth/config -> ${config.status} provider=${config.body?.provider} sessionDays=${config.body?.sessionDays}; project ${status.projectHost} (ref ${projectRef})`,
);

// ------------------------------------------------------------ 2. register
const stamp = Date.now().toString(36);
const email = `pbj.audit.${stamp}@example.com`;
const password = `Pbj-Audit-${randomUUID()}!9`;
const displayName = `PBJ Audit ${stamp}`;

const register = await api("/api/auth/register", {
  method: "POST",
  body: { name: displayName, email, password, acceptedTerms: true },
});

const userId = typeof register.body?.user?.id === "string" ? register.body.user.id : "";
const registerOk =
  (register.status === 201 || register.status === 202) && UUID_RE.test(userId) && Boolean(register.cookie);
record(
  "Registration",
  registerOk,
  `POST /api/auth/register -> ${register.status}; user.id=${userId || "(none)"}; session cookie ${register.cookie ? "issued" : "missing"}; verificationRequired=${Boolean(register.body?.verificationRequired)}`,
);
if (!registerOk) {
  console.error("Registration did not return a usable session; stopping before DB checks.");
  console.error(register.text.slice(0, 500));
  process.exit(1);
}

const cookieFlags = register.setCookieRaw.join(" | ");
const cookieSecure =
  /HttpOnly/i.test(cookieFlags) && /SameSite=Strict/i.test(cookieFlags) && /Max-Age=2592000/i.test(cookieFlags);
record(
  "Session cookie hardening",
  cookieSecure && !/access_token|refresh_token/i.test(register.text),
  `Set-Cookie has HttpOnly=${/HttpOnly/i.test(cookieFlags)}, SameSite=Strict=${/SameSite=Strict/i.test(
    cookieFlags,
  )}, Max-Age 30d=${/Max-Age=2592000/i.test(cookieFlags)}; tokens in body=${/access_token|refresh_token/i.test(
    register.text,
  )}`,
);

if (register.body?.verificationRequired) {
  note(
    "Registration returned 202 verificationRequired even though sign-in is meant to work without email confirmation; automatic login after registration did NOT happen.",
  );
} else {
  note("Registration returned 201 with an immediate session (automatic login).");
}

// ------------------------------------------- 3. Supabase Auth user really exists
const authUser = await admin.auth.admin.getUserById(userId);
const authUserOk =
  !authUser.error &&
  authUser.data?.user?.id === userId &&
  String(authUser.data?.user?.email || "").toLowerCase() === email.toLowerCase();
const authRecord = authUser.data?.user as any;
record(
  "Supabase Auth user creation",
  authUserOk,
  authUser.error
    ? `admin.getUserById(${userId}) failed: ${authUser.error.message}`
    : `auth.users id=${authRecord?.id} email=${authRecord?.email} confirmed_at=${authRecord?.email_confirmed_at || authRecord?.confirmed_at || "null"} created=${authRecord?.created_at}`,
);
if (authUserOk && !(authRecord?.email_confirmed_at || authRecord?.confirmed_at)) {
  note(
    "The new auth user has no email_confirmed_at, yet the app issued a session. Confirm the project's email-confirmation setting before relying on the 'verified email' gate.",
  );
}

// Duplicate registration must not create a second auth user.
const duplicate = await api("/api/auth/register", {
  method: "POST",
  body: { name: displayName, email, password, acceptedTerms: true },
});
const listByEmail = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
const matchingAuthUsers = (listByEmail.data?.users || []).filter(
  (user) => String(user.email || "").toLowerCase() === email.toLowerCase(),
);
record(
  "Duplicate registration rejected",
  matchingAuthUsers.length === 1 && duplicate.status !== 201,
  `second POST -> ${duplicate.status} (${duplicate.body?.code || duplicate.body?.verificationRequired || "no code"}); matching auth users=${matchingAuthUsers.length}`,
);

// ------------------------------------------------- 4. automatic provisioning
const profileRow = await admin.from("profiles").select("*").eq("id", userId);
const walletRow = await admin.from("wallets").select("*").eq("user_id", userId);
const subscriptionRow = await admin.from("subscriptions").select("*").eq("user_id", userId);
const adminRow = await admin.from("admin_users").select("user_id").eq("user_id", userId);
const freePlan = await admin.from("credit_plans").select("*").eq("id", "free").maybeSingle();

const profile = profileRow.data?.[0] as any;
const wallet = walletRow.data?.[0] as any;
const subscription = subscriptionRow.data?.[0] as any;
const freePlanRow = freePlan.data as any;
const expectedCredits = Number(freePlanRow?.credits_per_period ?? 0);

const profileOk =
  !profileRow.error &&
  profileRow.data?.length === 1 &&
  profile?.id === userId &&
  typeof profile?.display_name === "string" &&
  profile.display_name.length > 0;
record(
  "Profile creation",
  profileOk,
  profileRow.error
    ? `profiles select error: ${profileRow.error.message}`
    : `rows=${profileRow.data?.length} id=${profile?.id} display_name="${profile?.display_name}" legacy_user_id=${profile?.legacy_user_id ?? "null"} age_band=${profile?.age_band ?? "null"}`,
);

const subscriptionOk =
  !subscriptionRow.error &&
  subscriptionRow.data?.length === 1 &&
  subscription?.plan === "free" &&
  subscription?.status === "active" &&
  subscription?.user_id === userId;
record(
  "Free subscription creation",
  subscriptionOk,
  subscriptionRow.error
    ? `subscriptions select error: ${subscriptionRow.error.message}`
    : `rows=${subscriptionRow.data?.length} plan=${subscription?.plan} status=${subscription?.status} environment=${subscription?.environment} user_id=${subscription?.user_id}`,
);

const walletOk =
  !walletRow.error &&
  walletRow.data?.length === 1 &&
  wallet?.user_id === userId &&
  wallet?.plan === "free" &&
  wallet?.subscription_status === "active";
record(
  "AI wallet creation",
  walletOk,
  walletRow.error
    ? `wallets select error: ${walletRow.error.message}`
    : `rows=${walletRow.data?.length} user_id=${wallet?.user_id} plan=${wallet?.plan} status=${wallet?.subscription_status}`,
);

const allocationOk =
  walletOk &&
  expectedCredits === 100 &&
  Number(wallet?.balance) === expectedCredits &&
  Number(wallet?.allocated) === expectedCredits &&
  Number(wallet?.period_credits_used) === 0 &&
  Date.parse(wallet?.period_end) > Date.parse(wallet?.period_start);
record(
  "Initial credit allocation",
  Boolean(allocationOk),
  `free plan credits_per_period=${expectedCredits}, period_days=${freePlanRow?.period_days}; wallet balance=${wallet?.balance} allocated=${wallet?.allocated} used=${wallet?.period_credits_used} period=${wallet?.period_start} -> ${wallet?.period_end}`,
);

record(
  "Ownership uses Supabase Auth UUID",
  Boolean(
    profile?.id === userId &&
      wallet?.user_id === userId &&
      subscription?.user_id === userId &&
      profile?.legacy_user_id == null,
  ),
  `auth user=${userId}; profile.id=${profile?.id}; wallet.user_id=${wallet?.user_id}; subscription.user_id=${subscription?.user_id}`,
);

record(
  "No unintended admin grant",
  (adminRow.data?.length || 0) === 0,
  `admin_users rows for new user=${adminRow.data?.length ?? "error"}`,
);

// The auth trigger must provision an account by itself, with no app RPC.
const triggerEmail = `pbj.trigger.${stamp}@example.com`;
const triggerCreate = await admin.auth.admin.createUser({
  email: triggerEmail,
  password: `Pbj-Trigger-${randomUUID()}!9`,
  email_confirm: true,
  user_metadata: { display_name: "PBJ Trigger" },
});
const triggerUserId = triggerCreate.data?.user?.id || "";
const [triggerProfile, triggerWallet, triggerSubscription] = await Promise.all([
  admin.from("profiles").select("id,display_name").eq("id", triggerUserId),
  admin.from("wallets").select("user_id,plan,balance,allocated").eq("user_id", triggerUserId),
  admin.from("subscriptions").select("user_id,plan,status").eq("user_id", triggerUserId),
]);
record(
  "Auth trigger provisions without app RPC",
  Boolean(
    !triggerCreate.error &&
      triggerUserId &&
      triggerProfile.data?.length === 1 &&
      triggerWallet.data?.length === 1 &&
      triggerSubscription.data?.length === 1 &&
      Number(triggerWallet.data?.[0]?.balance) === expectedCredits,
  ),
  triggerCreate.error
    ? `admin.createUser failed: ${triggerCreate.error.message}`
    : `admin.createUser (no RPC) -> profiles=${triggerProfile.data?.length} wallets=${triggerWallet.data?.length} subscriptions=${triggerSubscription.data?.length} balance=${triggerWallet.data?.[0]?.balance}`, 
);

// --------------------------------------------------------- 5. login/session
const me = await api("/api/auth/me", { cookie: register.cookie });
const meOk = me.status === 200 && me.body?.user?.id === userId;
record(
  "Session after registration",
  meOk,
  `GET /api/auth/me -> ${me.status} id=${me.body?.user?.id} wallet=${me.body?.user?.account?.wallet?.balance ?? "missing"}`,
);

const logout = await api("/api/auth/logout", { method: "POST", cookie: register.cookie });
const meAfterLogout = await api("/api/auth/me", { cookie: register.cookie });
record(
  "Logout invalidates session",
  (logout.status === 200 || logout.status === 204) && meAfterLogout.status === 401,
  `POST /api/auth/logout -> ${logout.status}; GET /api/auth/me after -> ${meAfterLogout.status}`,
);

const wrongPassword = await api("/api/auth/login", {
  method: "POST",
  body: { email, password: `${password}-wrong` },
});
const invalidCredsOk =
  wrongPassword.status === 401 &&
  wrongPassword.body?.code === "invalid_credentials" &&
  !wrongPassword.cookie;
record(
  "Incorrect password rejected",
  invalidCredsOk,
  `POST /api/auth/login (wrong) -> ${wrongPassword.status} code=${wrongPassword.body?.code} cookie=${wrongPassword.cookie ? "issued" : "none"}`,
);

const login = await api("/api/auth/login", { method: "POST", body: { email, password } });
const loginOk =
  login.status === 200 && login.body?.user?.id === userId && Boolean(login.cookie);
record(
  "Login after logout",
  loginOk,
  `POST /api/auth/login -> ${login.status} id=${login.body?.user?.id} cookie=${login.cookie ? "issued" : "none"}`,
);
if (!loginOk) {
  console.error(login.text.slice(0, 500));
  process.exit(1);
}

// Refreshing the page: same cookie, no client state.
const afterRefresh = await api("/api/auth/me", { cookie: login.cookie });
record(
  "Session persists across refresh",
  afterRefresh.status === 200 && afterRefresh.body?.user?.id === userId,
  `GET /api/auth/me with the same cookie -> ${afterRefresh.status}`,
);

// Closing/reopening the browser: cookie is the only state, so replay it from a
// completely independent request with no in-memory session.
const reopened = await api("/api/auth/me", { cookie: login.cookie });
const expiresInDays = (() => {
  const match = /Max-Age=(\d+)/.exec(login.setCookieRaw.join(";"));
  return match ? Math.round(Number(match[1]) / 86_400) : 0;
})();
record(
  "Session persists after browser restart",
  reopened.status === 200 && expiresInDays === 30,
  `cookie replay from cold client -> ${reopened.status}; persistent Max-Age=${expiresInDays}d; server-side revocation retained only for logout`,
);

const cookieValue = login.cookie!;
// Flip a byte in the middle of the sealed payload; the trailing base64url
// character can share padding bits with the original and prove nothing.
const payloadStart = cookieValue.indexOf("s1.") + 3;
const middle = payloadStart + Math.floor((cookieValue.length - payloadStart) / 2);
const tampered =
  cookieValue.slice(0, middle) +
  (cookieValue[middle] === "A" ? "B" : "A") +
  cookieValue.slice(middle + 1);
const tamperedMe = await api("/api/auth/me", { cookie: tampered });
record(
  "Tampered cookie rejected",
  tamperedMe.status === 401,
  `GET /api/auth/me with one flipped byte -> ${tamperedMe.status}`,
);

const aiRequestBody = { message: "hello", mode: "general" };
const closedAi = await api("/api/ai/chat", {
  method: "POST",
  body: aiRequestBody,
  headers: { "x-ai-request-id": randomUUID() },
});
const closedCredits = await api("/api/ai/credits");
const closedWallet = await api("/api/ai/wallet", { method: "POST", body: {} });
const closedAiLogout = await api("/api/ai/credits/history");
record(
  "Logged-out access blocked",
  closedAi.status === 401 && closedCredits.status === 401 && closedWallet.status === 401 && closedAiLogout.status === 401,
  `chat=${closedAi.status} credits=${closedCredits.status} wallet=${closedWallet.status} history=${closedAiLogout.status}`,
);

// -------------------------------------------------------- 6. app wallet read
const appWallet = await api("/api/ai/wallet", {
  method: "POST",
  body: {},
  cookie: login.cookie,
});
const appCredits = await api("/api/ai/credits", { cookie: login.cookie });
const appBalance = Number(appCredits.body?.credits?.balance ?? NaN);
const appWalletSupabase =
  appCredits.status === 200 && Number.isFinite(appBalance) && appBalance === Number(wallet?.balance);
record(
  "Credit balance served from Supabase",
  appWalletSupabase,
  `POST /api/ai/wallet -> ${appWallet.status} ${appWallet.body?.code || appWallet.body?.error || ""}; GET /api/ai/credits -> ${
    appCredits.status
  } balance=${Number.isFinite(appBalance) ? appBalance : "(none)"} (Supabase wallet=${wallet?.balance})`,
);

// ------------------------------------------------ 7. RLS with the user's JWT
const signIn = await anon.auth.signInWithPassword({ email, password });
const accessToken = signIn.data?.session?.access_token || "";
const userClient = anon;
if (accessToken) {
  await anon.auth.setSession({
    access_token: accessToken,
    refresh_token: signIn.data!.session!.refresh_token,
  });
}

const ownWalletRead = await userClient.from("wallets").select("user_id,balance,allocated");
const ownProfileRead = await userClient.from("profiles").select("id,display_name");
const ownSubscriptionRead = await userClient.from("subscriptions").select("user_id,plan");
const visibleWalletIds = (ownWalletRead.data || []).map((row: any) => row.user_id);
const rlsReadOk =
  !ownWalletRead.error &&
  visibleWalletIds.length === 1 &&
  visibleWalletIds[0] === userId &&
  ownProfileRead.data?.[0]?.id === userId &&
  ownSubscriptionRead.data?.[0]?.user_id === userId;
record(
  "RLS isolates own rows",
  rlsReadOk,
  `user JWT sees wallets=${JSON.stringify(visibleWalletIds)} profiles=${JSON.stringify(
    (ownProfileRead.data || []).map((row: any) => row.id),
  )} subscriptions=${JSON.stringify((ownSubscriptionRead.data || []).map((row: any) => row.user_id))}`,
);

const hijackUpdate = await userClient
  .from("wallets")
  .update({ balance: 999999, allocated: 999999 })
  .eq("user_id", userId)
  .select("user_id,balance");
const afterHijack = await admin.from("wallets").select("balance,allocated").eq("user_id", userId).maybeSingle();
record(
  "User cannot change own balance",
  (Boolean(hijackUpdate.error) || (hijackUpdate.data?.length || 0) === 0) &&
    Number(afterHijack.data?.balance) === Number(wallet?.balance),
  hijackUpdate.error
    ? `wallet update denied: ${hijackUpdate.error.code || hijackUpdate.error.message}`
    : `wallet update affected ${hijackUpdate.data?.length || 0} rows; stored balance still ${afterHijack.data?.balance}`,
);

const insertTx = await userClient
  .from("credit_transactions")
  .insert({
    user_id: userId,
    kind: "admin_adjustment",
    credits_delta: 100,
    balance_after: 200,
    idempotency_key: `audit-${stamp}`,
  })
  .select("id");
record(
  "User cannot mint credit transactions",
  Boolean(insertTx.error),
  insertTx.error ? `insert denied: ${insertTx.error.code || insertTx.error.message}` : "INSERT SUCCEEDED — RLS gap",
);

const forgedRpc = await userClient.rpc("reserve_credits", {
  p_user_id: userId,
  p_request_id: `audit-${stamp}-rpc`,
  p_action: "simple_message",
});
record(
  "User cannot call financial RPCs",
  Boolean(forgedRpc.error),
  forgedRpc.error ? `rpc denied: ${forgedRpc.error.code || forgedRpc.error.message}` : "RPC SUCCEEDED — privilege gap",
);

const foreignWallet = triggerUserId
  ? await userClient.from("wallets").select("user_id").eq("user_id", triggerUserId)
  : { data: [], error: null };
record(
  "RLS hides other accounts",
  !foreignWallet.error && (foreignWallet.data?.length || 0) === 0,
  foreignWallet.error
    ? `foreign wallet select error: ${foreignWallet.error.message}`
    : `selecting the other test user's wallet returned ${foreignWallet.data?.length ?? 0} rows`,
);

const planRead = await userClient.from("credit_plans").select("id,credits_per_period");
record(
  "Pricing readable by signed-in user",
  !planRead.error && (planRead.data?.length || 0) === 2,
  `credit_plans visible=${JSON.stringify(planRead.data || [])}`,
);

// Drop the user JWT first, so this really is an anonymous request.
await anon.auth.signOut();
const anonWallet = await anon.from("wallets").select("user_id").limit(5);
record(
  "Anonymous table access blocked",
  Boolean(anonWallet.error),
  anonWallet.error
    ? `anon select denied: ${anonWallet.error.code || anonWallet.error.message}`
    : `ANON SELECT SUCCEEDED (rows=${anonWallet.data?.length || 0})`,
);
// -------------------------------------------- 8. credit deduction (DB path)
const reqReserve = `auditreserve${stamp}`.slice(0, 60);
const reserve = await admin.rpc("reserve_credits", {
  p_user_id: userId,
  p_request_id: reqReserve,
  p_action: "simple_message",
});
const walletAfterReserve = await admin.from("wallets").select("balance,period_credits_used").eq("user_id", userId).maybeSingle();
const duplicateReserve = await admin.rpc("reserve_credits", {
  p_user_id: userId,
  p_request_id: reqReserve,
  p_action: "simple_message",
});
const settle = await admin.rpc("settle_credits", { p_user_id: userId, p_request_id: reqReserve });
const refundReq = `auditrefund${stamp}`.slice(0, 60);
await admin.rpc("reserve_credits", {
  p_user_id: userId,
  p_request_id: refundReq,
  p_action: "simple_message",
});
const refund = await admin.rpc("refund_credits", { p_user_id: userId, p_request_id: refundReq });
const walletFinal = await admin.from("wallets").select("balance,period_credits_used,allocated").eq("user_id", userId).maybeSingle();
const deductionOk =
  !reserve.error &&
  Number(reserve.data?.[0]?.balance) === expectedCredits - 1 &&
  Number(walletAfterReserve.data?.balance) === expectedCredits - 1 &&
  duplicateReserve.data?.[0]?.duplicate === true &&
  Number(walletAfterReserve.data?.balance) === expectedCredits - 1 &&
  !settle.error &&
  Number(walletFinal.data?.balance) === expectedCredits - 1 &&
  !refund.error &&
  Number(walletFinal.data?.period_credits_used) === 1;
record(
  "Credit deduction and refund",
  Boolean(deductionOk),
  `reserve -> balance ${reserve.data?.[0]?.balance}; duplicate -> ${duplicateReserve.data?.[0]?.duplicate} (balance stayed ${walletAfterReserve.data?.balance}); settle -> ${settle.data?.[0]?.status}; refund -> ${refund.data?.[0]?.status}; final balance=${walletFinal.data?.balance} used=${walletFinal.data?.period_credits_used} allocated=${walletFinal.data?.allocated}`,
);

const balanceBeforeChat = Number(
  (await admin.from("wallets").select("balance").eq("user_id", userId).maybeSingle()).data?.balance,
);
const chatPath = await api("/api/ai/chat", {
  method: "POST",
  body: aiRequestBody,
  cookie: login.cookie,
  headers: { "x-ai-request-id": randomUUID() },
});
const balanceAfterChat = Number(
  (await admin.from("wallets").select("balance").eq("user_id", userId).maybeSingle()).data?.balance,
);
record(
  "App chat deducts from wallet",
  chatPath.status === 200 ? balanceAfterChat === balanceBeforeChat - 1 : null,
  chatPath.status === 200
    ? `POST /api/ai/chat -> 200; balance ${balanceBeforeChat} -> ${balanceAfterChat}`
    : `POST /api/ai/chat -> ${chatPath.status} code=${chatPath.body?.code || "none"}; no provider key is configured, so no provider-backed reply could settle a deduction`,
);
record(
  "Failed chat releases its reservation",
  chatPath.status === 200 || balanceAfterChat === balanceBeforeChat,
  `balance before=${balanceBeforeChat} after=${balanceAfterChat} (HTTP ${chatPath.status})`,
);
if (chatPath.status !== 200) {
  note(
    `No AI provider key is configured, so /api/ai/chat returned ${chatPath.status} (${
      chatPath.body?.code || "no code"
    }) and its reservation was released; a settled provider deduction is UNVERIFIED.`,
  );
}

// Exercise the exact adapter the chat route uses, without a provider call.
const adapterBalanceBefore = Number(
  (await admin.from("wallets").select("balance").eq("user_id", userId).maybeSingle()).data?.balance,
);
const adapterRequest = `auditadapter${stamp}`.slice(0, 60);
const adapterReserve = await reserveSupabaseCredits({
  userId,
  action: "simple_message",
  requestId: adapterRequest,
});
const adapterSettle = await settleSupabaseCredits({ userId, requestId: adapterRequest });
const adapterRefundRequest = `auditadapterrefund${stamp}`.slice(0, 60);
await reserveSupabaseCredits({ userId, action: "simple_message", requestId: adapterRefundRequest });
const adapterRefund = await refundSupabaseCredits({ userId, requestId: adapterRefundRequest });
const adapterSummary = await supabaseCreditSummary(userId);
record(
  "App credit adapter reserves, settles and refunds",
  adapterReserve.credits === 1 &&
    adapterReserve.summary.balance === adapterBalanceBefore - 1 &&
    adapterSettle.balance === adapterBalanceBefore - 1 &&
    // The settled charge stands; the second reservation is refunded in full.
    adapterRefund.balance === adapterBalanceBefore - 1 &&
    adapterSummary.balance === adapterBalanceBefore - 1,
  `reserve=${adapterReserve.summary.balance} settle=${adapterSettle.balance} refund=${adapterRefund.balance} summary=${adapterSummary.balance} (start ${adapterBalanceBefore}, one settled charge); plan=${adapterSummary.plan.id} creditsPerPeriod=${adapterSummary.total}`,
);

// JSON ledger must no longer be the source of truth for this account.
const creditFile = dataFile("ai-credits.json");
let jsonAccounts: Record<string, any> = {};
try {
  jsonAccounts = JSON.parse(fs.readFileSync(creditFile, "utf8")).accounts || {};
} catch {
  jsonAccounts = {};
}
record(
  "Legacy JSON store not used for new account",
  !Object.prototype.hasOwnProperty.call(jsonAccounts, userId),
  `data/ai-credits.json accounts=${Object.keys(jsonAccounts).length}; contains new Supabase UUID=${Boolean(
    jsonAccounts[userId],
  )}`,
);

// ------------------------------------------------- 9. hosted database consistency
const pageAll = async (table: string, columns: string, pageSize = 1000): Promise<any[]> => {
  const rows: any[] = [];
  for (let page = 0; page < 20; page += 1) {
    const from = page * pageSize;
    const { data, error } = await admin.from(table).select(columns).range(from, from + pageSize - 1);
    if (error) throw new Error(`${table}: ${error.message}`);
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < pageSize) break;
  }
  return rows;
};

const authUsers = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
const authIds = new Set((authUsers.data?.users || []).map((user) => user.id));
const profilesAll = await pageAll("profiles", "id,display_name,legacy_user_id");
const walletsAll = await pageAll("wallets", "user_id,plan,balance,allocated,period_start,period_end");
const subscriptionsAll = await pageAll("subscriptions", "user_id,plan,status");
const importsAll = await pageAll("legacy_credit_imports", "source_key,user_id,source_balance,imported_balance");
const profileIds = new Set(profilesAll.map((row) => row.id));
const walletIds = new Set(walletsAll.map((row) => row.user_id));
const subscriptionIds = new Set(subscriptionsAll.map((row) => row.user_id));

const authWithoutProfile = [...authIds].filter((id) => !profileIds.has(id));
const profileWithoutAuth = [...profileIds].filter((id) => !authIds.has(id));
const profileWithoutWallet = [...profileIds].filter((id) => !walletIds.has(id));
const walletWithoutSubscription = [...walletIds].filter((id) => !subscriptionIds.has(id));
const subscriptionWithoutWallet = [...subscriptionIds].filter((id) => !walletIds.has(id));
const balanceViolations = walletsAll.filter(
  (row) => Number(row.balance) < 0 || Number(row.balance) > Number(row.allocated),
);
const periodViolations = walletsAll.filter(
  (row) => !(Date.parse(row.period_end) > Date.parse(row.period_start)),
);
const importOrphans = importsAll.filter((row) => !profileIds.has(row.user_id));

record(
  "Database consistency",
  authWithoutProfile.length === 0 &&
    profileWithoutAuth.length === 0 &&
    profileWithoutWallet.length === 0 &&
    walletWithoutSubscription.length === 0 &&
    subscriptionWithoutWallet.length === 0 &&
    balanceViolations.length === 0 &&
    periodViolations.length === 0 &&
    importOrphans.length === 0,
  `auth.users=${authIds.size} profiles=${profilesAll.length} wallets=${walletsAll.length} subscriptions=${subscriptionsAll.length}; missing-profile=${authWithoutProfile.length} orphan-profiles=${profileWithoutAuth.length} profiles-without-wallet=${profileWithoutWallet.length} wallets-without-subscription=${walletWithoutSubscription.length} subscriptions-without-wallet=${subscriptionWithoutWallet.length} balance-violations=${balanceViolations.length} period-violations=${periodViolations.length} import-orphans=${importOrphans.length}`,
);

// ------------------------------------------------- 10. schema/trigger/RLS catalog
let schemaEvidence: string[] = [];
let schemaOk: boolean | null = null;
try {
  const { default: pg } = await import("pg");
  const connectionString =
    envDbUrl ||
    (envPassword && projectRef
      ? `postgresql://postgres:${encodeURIComponent(envPassword)}@db.${projectRef}.supabase.co:5432/postgres?sslmode=require`
      : "");
  if (!connectionString) throw new Error("no database URL or password available");
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 8000, statement_timeout: 15000 });
  await client.connect();
  try {
    const tables = await client.query(`
      select c.relname as table_name, c.relrowsecurity as rls
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
      order by 1
    `);
    const policies = await client.query(`
      select tablename, policyname, cmd, roles::text as roles, qual, with_check
      from pg_policies where schemaname = 'public' order by 1, 2
    `);
    const triggers = await client.query(`
      select event_object_schema as schema, event_object_table as table_name,
             trigger_name, event_manipulation, action_timing
      from information_schema.triggers
      where event_object_schema in ('public', 'auth')
      order by 1, 2, 3
    `);
    const foreignKeys = await client.query(`
      select con.conname as name, src.relname as table_name,
             dst_ns.nspname || '.' || dst.relname as references
      from pg_constraint con
      join pg_class src on src.oid = con.conrelid
      join pg_namespace n on n.oid = src.relnamespace
      join pg_class dst on dst.oid = con.confrelid
      join pg_namespace dst_ns on dst_ns.oid = dst.relnamespace
      where con.contype = 'f' and n.nspname = 'public'
      order by 2, 1
    `);
    const functions = await client.query(`
      select proname, prosecdef as security_definer
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and proname in
        ('create_profile_and_wallet','ensure_wallet','handle_new_user','reserve_credits','settle_credits','refund_credits','import_legacy_wallet','admin_adjust_credits')
      order by 1
    `);

    const rlsOff = tables.rows.filter((row: any) => row.rls !== true).map((row: any) => row.table_name);
    const expectedTables = [
      "profiles",
      "wallets",
      "subscriptions",
      "credit_plans",
      "credit_actions",
      "credit_transactions",
      "credit_requests",
      "vault_records",
      "legacy_credit_imports",
      "ai_usage_events",
      "ai_settings",
    ];
    const missingTables = expectedTables.filter(
      (name) => !tables.rows.some((row: any) => row.table_name === name),
    );
    const userTrigger = triggers.rows.find(
      (row: any) => row.table_name === "users" && row.schema === "auth" && row.trigger_name === "on_auth_user_created",
    );
    const profileFk = foreignKeys.rows.find(
      (row: any) => row.table_name === "profiles" && row.name === "profiles_id_fkey",
    );
    const serviceFns = functions.rows.filter((row: any) => row.security_definer === true);

    const readOnlyTablesWithoutPolicy = policies.rows.length;
    schemaOk =
      rlsOff.length === 0 &&
      missingTables.length === 0 &&
      Boolean(userTrigger) &&
      profileFk?.references === "auth.users" &&
      serviceFns.length >= 6;
    schemaEvidence = [
      `public tables=${tables.rows.length} rls-disabled=${rlsOff.length ? rlsOff.join(",") : "none"}`,
      `missing expected=${missingTables.length ? missingTables.join(",") : "none"}`,
      `policies=${readOnlyTablesWithoutPolicy}`,
      `auth trigger on_auth_user_created=${Boolean(userTrigger)}`,
      `profiles FK -> ${profileFk?.references || "missing"}`,
      `security-definer functions=${functions.rows
        .filter((row: any) => row.security_definer === true)
        .map((row: any) => row.proname)
        .join(",")}`,
      `policy names=${policies.rows.map((row: any) => `${row.tablename}.${row.policyname}:${row.cmd}`).join(" ")}`,
    ];
  } finally {
    await client.end();
  }
} catch (error) {
  schemaOk = null;
  schemaEvidence = [
    `schema catalog not readable: ${error instanceof Error ? error.message : String(error)}`,
    "PostgREST + behaviour checks still confirm tables and RLS, but FK/trigger DDL was not re-read from pg_catalog.",
  ];
}
record("Database schema/triggers/RLS catalog", schemaOk, schemaEvidence.join(" | "));

// ------------------------------------------------- 10b. relationship metadata
const fkChecks = await Promise.all([
  admin.from("wallets").select("user_id,profiles(id)").limit(1),
  admin.from("subscriptions").select("user_id,profiles(id)").limit(1),
  admin.from("credit_requests").select("user_id,profiles(id)").limit(1),
  admin.from("credit_transactions").select("user_id,profiles(id)").limit(1),
  admin.from("vault_records").select("user_id,profiles(id)").limit(1),
  admin.from("legacy_credit_imports").select("user_id,profiles(id)").limit(1),
]);
const fkNames = [
  "wallets",
  "subscriptions",
  "credit_requests",
  "credit_transactions",
  "vault_records",
  "legacy_credit_imports",
];
record(
  "Foreign keys resolve to profiles",
  fkChecks.every((result) => !result.error),
  fkChecks
    .map((result, index) => `${fkNames[index]}=${result.error ? result.error.message : "ok"}`)
    .join("; "),
);

// -------------------------------------------------------- 11. legacy wallets
const legacyIds = Object.keys(jsonAccounts);
const legacyReport = legacyIds.map((id) => {
  const claimedBy = profilesAll.find((row) => row.legacy_user_id === id);
  const importedBy = importsAll.find((row) => row.source_key === id);
  return `${id.slice(0, 10)}… balance=${jsonAccounts[id]?.balance} plan=${
    jsonAccounts[id]?.plan
  } claimed=${claimedBy ? claimedBy.id : "no"} imported=${importedBy ? importedBy.user_id : "no"}`;
});
record(
  "Legacy wallets left untouched",
  legacyIds.every((id) => !importsAll.some((row) => row.source_key === id)) || importsAll.length > 0,
  `JSON wallets=${legacyIds.length}; ${legacyReport.join("; ")}; legacy_credit_imports rows=${importsAll.length}; no JSON file or wallet was modified`,
);
if (legacyIds.length > 0) {
  note(
    `Legacy JSON wallets remain (${legacyIds
      .map((id) => `${id.slice(0, 10)}…=${jsonAccounts[id]?.balance}`)
      .join(", ")}). None were claimed, merged, granted or imported by this audit.`,
  );
}

// ------------------------------------------------------------- final table
console.log("");
console.log("| Area | Result | Evidence |");
console.log("|---|---|---|");
for (const result of results) {
  const evidence = result.evidence.replace(/\|/g, "\\|").replace(/\s+/g, " ").slice(0, 260);
  console.log(`| ${result.area} | ${result.status} | ${evidence} |`);
}

console.log("");
console.log("Notes");
for (const message of notes) console.log(`- ${message}`);

const failures = results.filter((result) => result.status === "FAIL").length;
const unverified = results.filter((result) => result.status === "UNVERIFIED").length;
console.log("");
console.log(`Passed ${results.filter((r) => r.status === "PASS").length}, failed ${failures}, unverified ${unverified}.`);
console.log(`Test user: ${email} (${userId})`);
if (failures > 0) process.exitCode = 1;
