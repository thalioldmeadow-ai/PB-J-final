/**
 * Phase 4 Supabase authentication tests.
 *
 * These exercise the real Express auth router. Supabase Auth and PostgREST are
 * mocked at the HTTP boundary so the suite can run without a hosted project or
 * credentials. The real database trigger/wallet rules remain covered by the
 * embedded-Postgres foundation and RLS suites.
 *
 * Run with: npm run auth:supabase:test
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";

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

const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "serene-auth-supabase-"));
process.chdir(workdir);
process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "https://phase4-test.supabase.co";
process.env.SUPABASE_ANON_KEY = "phase4-anon-key";
process.env.SUPABASE_SERVICE_ROLE_KEY = "phase4-service-role-key";
process.env.SUPABASE_AUTH_ENABLED = "false";

const { supabaseAuthConfigured } = await import("../server/supabaseAuth");
check("credentials alone do not activate Supabase auth", supabaseAuthConfigured() === false);
process.env.SUPABASE_AUTH_ENABLED = "true";
check("explicit opt-in activates Supabase auth", supabaseAuthConfigured() === true);

interface MockUser {
  id: string;
  email: string;
  password: string;
  email_confirmed_at: string | null;
  raw_user_meta_data: Record<string, unknown>;
  created_at: string;
}

interface MockProfile {
  id: string;
  display_name: string;
  age_band: string | null;
  settings: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

interface MockWallet {
  user_id: string;
  plan: "free";
  balance: string;
  allocated: string;
  period_credits_used: string;
  period_start: string;
  period_end: string;
  subscription_status: "active";
}

interface MockSubscription {
  user_id: string;
  plan: "free";
  status: "active";
  environment: "SANDBOX";
  purchased_at: string;
  expires_at: string;
}

const users = new Map<string, MockUser>();
const usersByEmail = new Map<string, string>();
const profiles = new Map<string, MockProfile>();
const wallets = new Map<string, MockWallet>();
/** Ciphertext rows the mocked PostgREST serves for the export test. */
const vaultRows = new Map<string, any[]>();
let vaultQueries = 0;

interface MockVaultDevice {
  user_id: string;
  device_id: string;
  label: string;
  key_version: number;
  last_seen_at: string;
  revoked_at: string | null;
}

const vaultDevices = new Map<string, Map<string, MockVaultDevice>>();
/** Synthetic storage failures used by the account-deletion tests. */
const deletionFailures = new Set<string>();
const stubbornProfiles = new Set<string>();
/** User-scoped spend/safety counters keyed "<table>:<user id>". */
const spendCounters = new Map<string, any[]>();
const deviceRows = (userId: string) => {
  if (!vaultDevices.has(userId)) vaultDevices.set(userId, new Map());
  return vaultDevices.get(userId)!;
};
const subscriptions = new Map<string, MockSubscription>();
const adminUsers = new Set<string>();
const tokens = new Map<string, { userId: string; expiresIn: number }>();
const refreshTokens = new Map<string, string>();
const verificationTokens = new Map<string, { userId: string; type: string; used: boolean }>();
let rpcCalls = 0;
let refreshCalls = 0;
let lastSignupRedirect = "";
let tokenCounter = 0;

const nowIso = () => new Date().toISOString();
const futureIso = (seconds = 3600) => new Date(Date.now() + seconds * 1000).toISOString();

const publicUser = (user: MockUser) => ({
  id: user.id,
  email: user.email,
  email_confirmed_at: user.email_confirmed_at,
  created_at: user.created_at,
  user_metadata: user.raw_user_meta_data,
});

const issueSession = (user: MockUser) => {
  tokenCounter += 1;
  const access = `access-token-${tokenCounter}-${randomUUID()}`;
  const refresh = `refresh-token-${tokenCounter}-${randomUUID()}`;
  const expiresIn = user.email.startsWith("short-") ? 1 : 3600;
  tokens.set(access, { userId: user.id, expiresIn });
  refreshTokens.set(refresh, user.id);
  return {
    access_token: access,
    refresh_token: refresh,
    expires_in: expiresIn,
    user: publicUser(user),
  };
};

const ensureAccount = (userId: string, displayName: string) => {
  const user = [...users.values()].find((entry) => entry.id === userId);
  if (!user) return;
  if (!profiles.has(userId)) {
    const created = nowIso();
    profiles.set(userId, {
      id: userId,
      display_name: displayName.slice(0, 80) || "Member",
      age_band: "adult",
      settings: { theme: "beige" },
      created_at: created,
      updated_at: created,
    });
  }
  if (!wallets.has(userId)) {
    const created = nowIso();
    wallets.set(userId, {
      user_id: userId,
      plan: "free",
      balance: "100.0000",
      allocated: "100.0000",
      period_credits_used: "0.0000",
      period_start: created,
      period_end: futureIso(86_400),
      subscription_status: "active",
    });
  }
  if (!subscriptions.has(userId)) {
    subscriptions.set(userId, {
      user_id: userId,
      plan: "free",
      status: "active",
      environment: "SANDBOX",
      purchased_at: nowIso(),
      expires_at: futureIso(86_400),
    });
  }
};

const createUser = (email: string, password: string, confirmed: boolean): MockUser => {
  const user: MockUser = {
    id: randomUUID(),
    email: email.toLowerCase(),
    password,
    email_confirmed_at: confirmed ? nowIso() : null,
    raw_user_meta_data: { display_name: email.split("@")[0] },
    created_at: nowIso(),
  };
  users.set(user.id, user);
  usersByEmail.set(user.email, user.id);
  ensureAccount(user.id, String(user.raw_user_meta_data.display_name));
  return user;
};

const json = (status: number, payload: unknown) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const noContent = (status = 204) => new Response(null, { status });

const realFetch = globalThis.fetch;
const supabaseFetch = async (input: any, init?: any): Promise<Response> => {
  const rawUrl = typeof input === "string" ? input : input?.url || "";
  if (!rawUrl.startsWith(process.env.SUPABASE_URL!)) return realFetch(input, init);
  const url = new URL(rawUrl);
  const method = String(init?.method || "GET").toUpperCase();
  let body: any = {};
  if (init?.body) {
    try {
      body = JSON.parse(String(init.body));
    } catch {
      body = {};
    }
  }

  if (url.pathname === "/auth/v1/signup") {
    lastSignupRedirect = url.searchParams.get("redirect_to") || "";
    const email = String(body.email || "").toLowerCase();
    const password = String(body.password || "");
    // Mirrors GoTrue's pre-send validation and its mailer quota.
    if (email.endsWith("@invalid.test")) {
      return json(400, {
        code: 400,
        error_code: "email_address_invalid",
        msg: `Email address "${email}" is invalid`,
      });
    }
    if (email.endsWith("@rate.test")) {
      return json(429, {
        code: 429,
        error_code: "over_email_send_rate_limit",
        msg: "email rate limit exceeded",
      });
    }
    if (usersByEmail.has(email)) return json(422, { msg: "User already registered" });
    if (password.length < 8) return json(422, { msg: "Password should be at least 8 characters" });
    const user = createUser(email, password, false);
    if (body.data?.display_name) user.raw_user_meta_data.display_name = body.data.display_name;
    const tokenHash = `signup-${randomUUID()}`;
    verificationTokens.set(tokenHash, { userId: user.id, type: "signup", used: false });
    return json(200, { user: publicUser(user) });
  }

  if (url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "password") {
    const user = users.get(usersByEmail.get(String(body.email || "").toLowerCase()) || "");
    if (!user || user.password !== body.password) {
      return json(400, { error_code: "invalid_grant", msg: "Invalid login credentials" });
    }
    if (!user.email_confirmed_at) {
      return json(400, { error_code: "email_not_confirmed", msg: "Email not confirmed" });
    }
    return json(200, issueSession(user));
  }

  if (url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "refresh_token") {
    const userId = refreshTokens.get(String(body.refresh_token || ""));
    const user = userId ? users.get(userId) : undefined;
    if (!user) return json(401, { error_code: "invalid_grant", msg: "Invalid Refresh Token" });
    refreshCalls += 1;
    return json(200, issueSession(user));
  }

  if (url.pathname === "/auth/v1/verify") {
    const record = verificationTokens.get(String(body.token_hash || ""));
    if (!record || record.used) return json(401, { msg: "Token has expired or is invalid" });
    record.used = true;
    const user = users.get(record.userId);
    if (!user) return json(401, { msg: "Token has expired or is invalid" });
    if (record.type === "signup" && user.email_confirmed_at) {
      return json(409, { msg: "Email already confirmed" });
    }
    user.email_confirmed_at = nowIso();
    return json(200, issueSession(user));
  }

  if (url.pathname === "/auth/v1/recover") {
    const user = users.get(usersByEmail.get(String(body.email || "").toLowerCase()) || "");
    if (user) {
      const tokenHash = `recovery-${randomUUID()}`;
      verificationTokens.set(tokenHash, { userId: user.id, type: "recovery", used: false });
    }
    return json(200, {});
  }

  if (url.pathname === "/auth/v1/resend") {
    const user = users.get(usersByEmail.get(String(body.email || "").toLowerCase()) || "");
    if (user && !user.email_confirmed_at) {
      const tokenHash = `signup-${randomUUID()}`;
      verificationTokens.set(tokenHash, { userId: user.id, type: "signup", used: false });
    }
    return json(200, {});
  }

  if (url.pathname === "/auth/v1/user") {
    const auth = String(init?.headers?.Authorization || init?.headers?.authorization || "");
    const access = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const record = tokens.get(access);
    const user = record ? users.get(record.userId) : undefined;
    if (!user) return json(401, { msg: "invalid token" });
    if (method === "PUT") {
      if (typeof body.password !== "string" || body.password.length < 8) {
        return json(422, { msg: "Password should be at least 8 characters" });
      }
      user.password = body.password;
    }
    return json(200, publicUser(user));
  }

  if (url.pathname === "/auth/v1/logout") {
    return noContent();
  }

  if (url.pathname.startsWith("/auth/v1/admin/users/") && method === "DELETE") {
    const id = decodeURIComponent(url.pathname.split("/").pop() || "");
    const user = users.get(id);
    if (!user) return json(404, { msg: "User not found" });
    if (deletionFailures.has(id)) return json(500, { msg: "Database error deleting user" });
    users.delete(id);
    usersByEmail.delete(user.email);
    profiles.delete(id);
    wallets.delete(id);
    subscriptions.delete(id);
    adminUsers.delete(id);
    vaultRows.delete(id);
    vaultDevices.delete(id);
    if (stubbornProfiles.has(id)) {
      // A cascade that failed to finish: the sign-in is gone, the profile is not.
      profiles.set(id, {
        id,
        display_name: "Stubborn",
        age_band: null,
        settings: {},
        created_at: nowIso(),
        updated_at: nowIso(),
      });
    }
    return json(200, {});
  }

  if (url.pathname === "/rest/v1/ai_spend_counters" || url.pathname === "/rest/v1/ai_safety_daily") {
    const scopeId = (url.searchParams.get("scope_id") || "").replace(/^eq\./, "");
    const key = `${url.pathname}:${scopeId}`;
    if (method === "DELETE") {
      spendCounters.delete(key);
      return noContent(204);
    }
    return json(200, spendCounters.get(key) || []);
  }

  if (url.pathname === "/rest/v1/profiles" && method === "DELETE") {
    const id = (url.searchParams.get("id") || "").replace(/^eq\./, "");
    if (stubbornProfiles.has(id)) return json(500, { message: "could not delete profile" });
    profiles.delete(id);
    wallets.delete(id);
    subscriptions.delete(id);
    return noContent(204);
  }

  if (url.pathname === "/rest/v1/rpc/create_profile_and_wallet") {
    rpcCalls += 1;
    ensureAccount(String(body.p_user_id), String(body.p_display_name || "Member"));
    return noContent();
  }

  if (url.pathname === "/rest/v1/profiles") {
    const id = (url.searchParams.get("id") || "").replace(/^eq\./, "");
    if (method === "PATCH") {
      const profile = profiles.get(id);
      if (!profile) return json(404, { message: "not found" });
      profile.display_name = String(body.display_name || profile.display_name).slice(0, 80);
      profile.updated_at = nowIso();
      return json(200, [profile]);
    }
    const profile = profiles.get(id);
    return json(200, profile ? [profile] : []);
  }

  if (url.pathname === "/rest/v1/wallets") {
    const id = (url.searchParams.get("user_id") || "").replace(/^eq\./, "");
    const wallet = wallets.get(id);
    return json(200, wallet ? [wallet] : []);
  }

  if (url.pathname === "/rest/v1/subscriptions") {
    const id = (url.searchParams.get("user_id") || "").replace(/^eq\./, "");
    const subscription = subscriptions.get(id);
    return json(200, subscription ? [subscription] : []);
  }

  if (url.pathname.startsWith("/auth/v1/admin/users/") && method === "PUT") {
    const id = decodeURIComponent(url.pathname.split("/").pop() || "");
    const user = users.get(id);
    if (!user) return json(404, { msg: "User not found" });
    if (typeof body.password !== "string" || body.password.length < 8) {
      return json(422, { msg: "Password should be at least 8 characters" });
    }
    user.password = body.password;
    return json(200, publicUser(user));
  }

  if (url.pathname === "/rest/v1/admin_users") {
    const id = (url.searchParams.get("user_id") || "").replace(/^eq\./, "");
    return json(200, adminUsers.has(id) ? [{ user_id: id }] : []);
  }

  if (url.pathname === "/rest/v1/vault_key_wraps") {
    // Enrolment upserts wraps; the revocation checks only need the write to succeed.
    return method === "GET" ? json(200, []) : noContent(201);
  }

  if (url.pathname === "/rest/v1/vault_devices") {
    const userId = (url.searchParams.get("user_id") || "").replace(/^eq\./, "");
    const wanted = (url.searchParams.get("device_id") || "").replace(/^eq\./, "");
    const rows = [...deviceRows(userId).values()].filter((row) => !wanted || row.device_id === wanted);
    if (method === "GET") return json(200, rows);
    if (method === "POST") {
      for (const incoming of Array.isArray(body) ? body : [body]) {
        // The row body carries its own user_id; the query string does not.
        const owner = String(incoming.user_id || userId);
        const existing = deviceRows(owner).get(String(incoming.device_id));
        deviceRows(owner).set(String(incoming.device_id), {
          user_id: owner,
          device_id: String(incoming.device_id),
          label: String(incoming.label ?? "Device"),
          key_version: Number(incoming.key_version ?? 1),
          last_seen_at: String(incoming.last_seen_at ?? nowIso()),
          // merge-duplicates never clears a revocation the payload omits.
          revoked_at: existing?.revoked_at ?? incoming.revoked_at ?? null,
        });
      }
      return noContent(201);
    }
    if (method === "PATCH") {
      for (const row of rows) Object.assign(row, body, { revoked_at: row.revoked_at ?? body.revoked_at ?? null });
      return json(200, rows);
    }
  }

  if (url.pathname === "/rest/v1/vault_records") {
    // PostgREST never returns more than the server's row cap, whatever the
    // caller asks for; the export has to page to see everything.
    const id = (url.searchParams.get("user_id") || "").replace(/^eq\./, "");
    const cap = Math.min(Number(url.searchParams.get("limit") || "1000"), 1000);
    const offset = Number(url.searchParams.get("offset") || "0");
    vaultQueries += 1;
    return json(200, (vaultRows.get(id) || []).slice(offset, offset + cap));
  }

  if (
    [
      "/rest/v1/credit_transactions",
      "/rest/v1/credit_requests",
      "/rest/v1/ai_usage_events",
      "/rest/v1/ai_usage_daily",
      "/rest/v1/billing_customer_aliases",
      "/rest/v1/legacy_credit_imports",
    ].includes(url.pathname)
  ) {
    // Empty collections are enough to prove the export shape; the rows
    // themselves are covered by the database suites.
    return json(200, []);
  }

  return json(500, { message: `unexpected mocked Supabase request: ${method} ${url.pathname}` });
};

(globalThis as any).fetch = supabaseFetch;

const authRouter = await import("../server/auth");
const syncRouter = await import("../server/sync");
const app = express();
app.use("/api/auth", express.json({ limit: "32kb" }), authRouter.default);
app.use("/api/sync", express.json({ limit: "256kb" }), syncRouter.default);
const listener = app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => listener.once("listening", () => resolve()));
const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
process.env.APP_ORIGIN = base;

const call = async (route: string, init?: RequestInit) => {
  const response = await realFetch(`${base}${route}`, { ...init, redirect: "manual" });
  let body: any = null;
  const type = response.headers.get("content-type") || "";
  if (type.includes("application/json")) {
    try {
      body = await response.json();
    } catch {
      body = null;
    }
  }
  const setCookie = response.headers.get("set-cookie") || "";
  return {
    status: response.status,
    body,
    location: response.headers.get("location") || "",
    setCookie,
    cookie: setCookie.split(";")[0],
    disposition: response.headers.get("content-disposition") || "",
  };
};

const jsonHeaders = (cookie?: string) => ({
  "Content-Type": "application/json",
  ...(cookie ? { Cookie: cookie } : {}),
});

const register = (email: string, password = "correct horse battery", extra: Record<string, unknown> = {}) =>
  call("/api/auth/register", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({
      name: "Test Person",
      email,
      password,
      acceptedTerms: true,
      ...extra,
    }),
  });

const login = (email: string, password = "correct horse battery") =>
  call("/api/auth/login", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ email, password }),
  });

const confirm = async (email: string) => {
  const user = users.get(usersByEmail.get(email) || "");
  if (!user) throw new Error("test user missing");
  const entry = [...verificationTokens.entries()].find(
    ([, value]) => value.userId === user.id && value.type === "signup" && !value.used,
  );
  if (!entry) throw new Error("verification token missing");
  return call(`/api/auth/callback?token_hash=${encodeURIComponent(entry[0])}&type=signup`);
};

try {
  // --- registration and validation ---------------------------------------
  let response = await call("/api/auth/config");
  check("config reports Supabase", response.body?.provider === "supabase" && response.body?.emailVerification === true, response.body);

  response = await register("ada@example.test");
  check("valid registration asks for email verification", response.status === 202
    && response.body?.verificationRequired === true
    && !response.setCookie, response.body);
  const ada = users.get(usersByEmail.get("ada@example.test") || "")!;
  check("registration creates exactly one profile", profiles.size === 1 && profiles.has(ada.id), [...profiles.keys()]);
  check("registration creates exactly one Free wallet", wallets.size === 1
    && wallets.get(ada.id)?.plan === "free"
    && Number(wallets.get(ada.id)?.balance) === 100, wallets.get(ada.id));
  check("registration creates exactly one Free subscription", subscriptions.size === 1
    && subscriptions.get(ada.id)?.plan === "free"
    && subscriptions.get(ada.id)?.status === "active"
    && subscriptions.get(ada.id)?.environment === "SANDBOX", subscriptions.get(ada.id));
  check("registration never assigns an administrator", !fs.existsSync(path.join(workdir, "data", "auth.json")));
  check("the verification email points at the server callback", lastSignupRedirect === `${base}/api/auth/callback`, lastSignupRedirect);

  response = await register("ada@example.test", "different password");
  check("duplicate registration is non-enumerating", response.status === 202
    && response.body?.verificationRequired === true, response.body);
  check("duplicate registration cannot add a wallet", wallets.size === 1, wallets.size);

  response = await register("not-an-email");
  check("invalid email is rejected", response.status === 400 && response.body?.code === "bad_email", response.body);

  response = await register("blocked@invalid.test");
  check(
    "a provider email-domain rejection is reported as an invalid address",
    response.status === 400 && response.body?.code === "email_invalid",
    response.body,
  );

  response = await register("throttled@rate.test");
  check(
    "a provider email rate limit stays a rate limit",
    response.status === 429 && response.body?.code === "rate_limited",
    response.body,
  );
  check(
    "a rejected signup creates no user",
    !usersByEmail.has("blocked@invalid.test") && !usersByEmail.has("throttled@rate.test"),
  );

  response = await register("weak@example.test", "short");
  check("weak password is rejected", response.status === 400 && response.body?.code === "weak_password", response.body);

  response = await register("terms@example.test", "correct horse battery", { acceptedTerms: false });
  check("terms acceptance is required", response.status === 400 && response.body?.code === "terms_required", response.body);

  response = await register("plan@example.test", "correct horse battery", {
    plan: "plus",
    credits: 999999,
    subscriptionStatus: "active",
    userId: randomUUID(),
  });
  const attemptedPlan = users.get(usersByEmail.get("plan@example.test") || "");
  check("browser-supplied plan and credit fields are ignored", response.status === 202
    && Boolean(attemptedPlan)
    && wallets.get(attemptedPlan!.id)?.plan === "free"
    && Number(wallets.get(attemptedPlan!.id)?.balance) === 100
    && subscriptions.get(attemptedPlan!.id)?.plan === "free", {
      status: response.status,
      wallet: attemptedPlan ? wallets.get(attemptedPlan.id) : null,
    });

  // --- unverified login and resend ---------------------------------------
  response = await login("ada@example.test");
  check("unverified login is refused", response.status === 403
    && response.body?.code === "email_verification_required"
    && !response.setCookie, response.body);

  response = await call("/api/auth/resend-verification", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ email: "ada@example.test" }),
  });
  check("verification email can be resent", response.status === 202 && response.body?.ok === true, response.body);

  // --- resend throttling --------------------------------------------------
  const resendStatuses: number[] = [];
  for (let attempt = 0; attempt < 11; attempt += 1) {
    const limited = await call("/api/auth/resend-verification", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ email: "throttle@example.test" }),
    });
    resendStatuses.push(limited.status);
  }
  check("verification resend is throttled per address",
    resendStatuses.slice(0, 10).every((status) => status === 202)
    && resendStatuses[10] === 429, resendStatuses);

  // --- email confirmation and account load -------------------------------
  response = await confirm("ada@example.test");
  check("valid verification redirects to the success page", response.status === 302
    && response.location === "/#/auth/verified?status=success", response.location);
  check("verification sets an HttpOnly Strict session", /HttpOnly/i.test(response.setCookie)
    && /SameSite=Strict/i.test(response.setCookie), response.setCookie);
  const adaCookie = response.cookie;

  response = await call("/api/auth/me", { headers: { Cookie: adaCookie } });
  check("confirmed session identifies the Supabase user", response.status === 200
    && response.body?.user?.id === ada.id
    && response.body?.user?.email === "ada@example.test"
    && response.body?.user?.emailVerified === true, response.body);

  response = await login("ada@example.test");
  check("verified credentials log in", response.status === 200
    && response.body?.user?.id === ada.id
    && response.body?.user?.account?.wallet?.balance === 100
    && response.body?.user?.account?.subscription?.plan === "free", response.body);

  response = await login("ada@example.test", "wrong password");
  check("wrong password is rejected", response.status === 401 && response.body?.code === "invalid_credentials", response.body);

  response = await call(`/api/auth/callback?token_hash=${encodeURIComponent("already-used")}&type=signup`);
  check("invalid or used verification links fail safely", response.status === 302
    && response.location.includes("status=error"), response.location);

  const unusedSignup = [...verificationTokens.entries()].find(
    ([, value]) => value.userId === ada.id && value.type === "signup" && !value.used,
  );
  response = await call(`/api/auth/callback?token_hash=${encodeURIComponent(unusedSignup?.[0] || "missing")}&type=signup`);
  check("already-verified accounts get the already-verified state", response.status === 302
    && response.location.includes("reason=already_verified"), response.location);

  // --- session refresh ----------------------------------------------------
  const shortUser = createUser("short-refresh@example.test", "refresh password", true);
  const shortLogin = await login("short-refresh@example.test", "refresh password");
  check("short-lived session logs in", shortLogin.status === 200 && Boolean(shortLogin.cookie), shortLogin.body);
  const beforeRefresh = refreshCalls;
  response = await call("/api/auth/me", { headers: { Cookie: shortLogin.cookie } });
  check("an expired access token is refreshed", response.status === 200
    && response.body?.user?.id === shortUser.id
    && refreshCalls > beforeRefresh
    && Boolean(response.setCookie), { body: response.body, refreshCalls });

  // --- password reset -----------------------------------------------------
  response = await call("/api/auth/forgot-password", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ email: "ada@example.test" }),
  });
  check("known email gets a generic reset response", response.status === 202
    && response.body?.ok === true, response.body);
  const resetEntry = [...verificationTokens.entries()].find(
    ([, value]) => value.userId === ada.id && value.type === "recovery" && !value.used,
  );
  check("reset email token was created", Boolean(resetEntry));

  response = await call("/api/auth/forgot-password", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ email: "missing@example.test" }),
  });
  check("unknown email gets the same generic reset response", response.status === 202
    && response.body?.ok === true, response.body);

  response = await call(`/api/auth/callback?token_hash=${encodeURIComponent(resetEntry![0])}&type=recovery`);
  check("recovery link opens the reset page", response.status === 302
    && response.location === "/#/auth/reset?status=ready", response.location);
  const resetCookie = response.setCookie.split(";")[0];

  response = await call("/api/auth/reset-password", {
    method: "POST",
    headers: jsonHeaders(resetCookie),
    body: JSON.stringify({ password: "new account password", confirmPassword: "different" }),
  });
  check("mismatched new passwords are rejected", response.status === 400
    && response.body?.code === "password_mismatch", response.body);

  response = await call("/api/auth/reset-password", {
    method: "POST",
    headers: jsonHeaders(resetCookie),
    body: JSON.stringify({ password: "new account password", confirmPassword: "new account password" }),
  });
  check("valid recovery link changes the account password", response.status === 200
    && response.body?.ok === true, response.body);

  response = await login("ada@example.test", "correct horse battery");
  check("old password no longer works", response.status === 401, response.body);
  response = await login("ada@example.test", "new account password");
  check("new password works", response.status === 200 && response.body?.user?.id === ada.id, response.body);
  const freshLoginCookie = response.cookie;

  // --- impersonation and duplicate-wallet attempts -----------------------
  response = await call("/api/auth/me", {
    headers: {
      Cookie: freshLoginCookie,
      "x-serene-user": randomUUID(),
      "x-user-id": randomUUID(),
      "x-supabase-user": randomUUID(),
    },
  });
  check("browser-supplied ids cannot impersonate another account", response.status === 200
    && response.body?.user?.id === ada.id, response.body);

  const walletCountBefore = wallets.size;
  await call("/api/auth/me", { headers: { Cookie: freshLoginCookie } });
  await call("/api/auth/me", { headers: { Cookie: freshLoginCookie } });
  await login("ada@example.test", "new account password");
  check("repeated logins and reads do not create another wallet", wallets.size === walletCountBefore
    && Number(wallets.get(ada.id)?.balance) === 100, { walletCountBefore, wallets: wallets.size });
  check("the idempotent account RPC was used", rpcCalls >= 3, rpcCalls);

  // --- account export -----------------------------------------------------
  response = await call("/api/auth/export");
  check("export requires a session", response.status === 401
    && response.body?.code === "auth_required", response.body);

  response = await call("/api/auth/account", {
    method: "DELETE",
    headers: jsonHeaders(),
    body: JSON.stringify({ confirm: "DELETE" }),
  });
  check("deletion requires a session even with the right confirmation", response.status === 401
    && response.body?.code === "auth_required", response.body);

  response = await call("/api/auth/sign-out-everywhere", { method: "POST" });
  check("sign out everywhere requires a session", response.status === 401
    && response.body?.code === "auth_required", response.body);

  const lifeUser = createUser("lifecycle@example.test", "lifecycle password", true);
  const lifeLogin = await login("lifecycle@example.test", "lifecycle password");
  const lifeCookie = lifeLogin.cookie;
  check("lifecycle account signs in", lifeLogin.status === 200 && Boolean(lifeCookie), lifeLogin.body);

  // More rows than the mocked server will return in one response.
  vaultRows.set(
    lifeUser.id,
    Array.from({ length: 1_200 }, (_, index) => ({
      collection: "stage86_bulk",
      record_id: `bulk-${index}`,
      ciphertext: JSON.stringify({ v: 1, alg: "A256GCM", iv: "iv", ct: `ct-${index}` }),
      revision: 1,
      deleted_at: null,
      client_updated_at: nowIso(),
      created_at: nowIso(),
      updated_at: nowIso(),
    })),
  );
  const vaultQueriesBefore = vaultQueries;

  response = await call("/api/auth/export", { headers: { Cookie: lifeCookie } });
  const exportText = JSON.stringify(response.body);
  check("export returns the signed-in account's own data", response.status === 200
    && response.body?.format === "pbj-account-export-v1"
    && response.body?.account?.id === lifeUser.id
    && response.body?.account?.email === "lifecycle@example.test"
    && response.body?.profile?.display_name === "lifecycle"
    && Number(response.body?.wallet?.balance) === 100
    && Array.isArray(response.body?.vaultRecords?.records), response.body);
  check("export is offered as a download", /attachment/i.test(response.disposition)
    && /json/i.test(response.disposition), response.disposition);
  check("export never contains a password hash or the service-role key",
    !exportText.includes("lifecycle password")
    && !exportText.includes("phase4-service-role-key")
    && !/auth_hash|authHash|"salt"/i.test(exportText),
    Object.keys(response.body || {}));
  check("export pages past the server row cap instead of cutting off at 1,000 records",
    (response.body?.vaultRecords?.records || []).length === 1_200
    && vaultQueries - vaultQueriesBefore === 3,
    { rows: (response.body?.vaultRecords?.records || []).length, pages: vaultQueries - vaultQueriesBefore });
  check("export includes the profile's age band and settings",
    response.body?.profile?.age_band === "adult" && response.body?.profile?.settings?.theme === "beige",
    response.body?.profile);
  check("export keeps each collection separate", Array.isArray(response.body?.creditTransactions)
    && Array.isArray(response.body?.aiUsageEvents)
    && Array.isArray(response.body?.creditRequests)
    && Array.isArray(response.body?.billingAliases)
    && Array.isArray(response.body?.legacyCreditImports), Object.keys(response.body || {}));

  // --- device revocation --------------------------------------------------
  const deviceAccount = createUser("devices-a@example.test", "device account password", true);
  const deviceAccountB = createUser("devices-b@example.test", "device account password", true);
  const deviceACookie = (await login("devices-a@example.test", "device account password")).cookie;
  const deviceBCookie = (await login("devices-b@example.test", "device account password")).cookie;
  check("both device accounts sign in", Boolean(deviceACookie) && Boolean(deviceBCookie));

  const deviceOne = "synthdevice0001";
  const deviceTwo = "synthdevice0002";
  const deviceBOne = "synthdevice000b";
  const keyringBody = (deviceId: string) => ({
    deviceId,
    label: "Synthetic device",
    keyVersion: 1,
    wraps: [
      { method: "recovery", keyVersion: 1, wrapped: { v: 1, alg: "A256GCM", iv: "abcdefghijklmnop", ct: "abcdefghijklmnopqrstuv" } },
    ],
  });
  const syncCall = (route: string, cookie: string, deviceId: string | null, init: { method?: string; body?: unknown } = {}) =>
    call(route, {
      method: init.method || "GET",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookie,
        ...(deviceId ? { "x-pbj-device-id": deviceId } : {}),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });

  response = await call(`/api/sync/devices/${deviceOne}/revoke`, {
    method: "POST",
    headers: jsonHeaders(),
    body: "{}",
  });
  check("revoking a device requires a session", response.status === 401, response.body);

  response = await syncCall("/api/sync/pull", deviceACookie, null);
  check("a sync request must name its device", response.status === 400 && response.body?.code === "device_required", response.body);
  response = await syncCall("/api/sync/pull", deviceACookie, "unknown-device-0001");
  check("an unenrolled device cannot pull", response.status === 403 && response.body?.code === "device_not_enrolled", response.body);

  response = await syncCall("/api/sync/keyring", deviceACookie, deviceOne, {
    method: "POST",
    body: { ...keyringBody(deviceTwo) },
  });
  check("a device cannot enrol under a different device id", response.status === 400 && response.body?.code === "device_mismatch", response.body);

  response = await syncCall("/api/sync/keyring", deviceACookie, deviceOne, { method: "POST", body: keyringBody(deviceOne) });
  check("the first device enrols", response.status === 200 && response.body?.ok === true, response.body);
  response = await syncCall("/api/sync/keyring", deviceACookie, deviceOne);
  check("the owning account can list its devices", response.status === 200
    && response.body?.devices?.length === 1
    && response.body.devices[0].deviceId === deviceOne
    && response.body.devices[0].revokedAt === null, response.body?.devices);
  response = await syncCall("/api/sync/pull", deviceACookie, deviceOne);
  check("the enrolled device can pull", response.status === 200 && Array.isArray(response.body?.records), response.body);

  response = await syncCall("/api/sync/keyring", deviceACookie, deviceTwo, { method: "POST", body: keyringBody(deviceTwo) });
  check("a second device enrols", response.status === 200, response.body);
  response = await syncCall("/api/sync/keyring", deviceACookie, deviceOne);
  check("both devices are listed before revocation", response.status === 200 && response.body?.devices?.length === 2, response.body?.devices);

  response = await syncCall(`/api/sync/devices/${deviceTwo}/revoke`, deviceACookie, deviceOne, { method: "POST", body: {} });
  const revokedAt = response.body?.revokedAt;
  check("the owner can revoke one of its devices", response.status === 200 && response.body?.ok === true
    && typeof revokedAt === "string" && !Number.isNaN(Date.parse(revokedAt)), response.body);

  const recordsBeforeRevokedPush = vaultRows.get(deviceAccount.id)?.length ?? 0;
  response = await syncCall("/api/sync/pull", deviceACookie, deviceTwo);
  check("a revoked device cannot pull", response.status === 403 && response.body?.code === "device_revoked", response.body);
  response = await syncCall("/api/sync/push", deviceACookie, deviceTwo, { method: "POST", body: {} });
  check("a revoked device is refused before its payload is read", response.status === 403
    && response.body?.code === "device_revoked" && (vaultRows.get(deviceAccount.id)?.length ?? 0) === recordsBeforeRevokedPush, response.body);
  response = await syncCall("/api/sync/keyring", deviceACookie, deviceTwo);
  check("a revoked device cannot read the keyring", response.status === 403 && response.body?.code === "device_revoked", response.body);

  response = await syncCall("/api/sync/keyring", deviceACookie, deviceTwo, {
    method: "POST",
    body: { ...keyringBody(deviceTwo), revoked_at: null },
  });
  check("a revoked device cannot re-enrol or clear its revocation", response.status === 403
    && response.body?.code === "device_revoked"
    && deviceRows(deviceAccount.id).get(deviceTwo)?.revoked_at === revokedAt, deviceRows(deviceAccount.id).get(deviceTwo));

  response = await syncCall("/api/sync/pull", deviceACookie, deviceOne);
  check("the remaining device keeps working", response.status === 200, response.status);
  response = await syncCall("/api/sync/keyring", deviceACookie, deviceOne);
  const listed = response.body?.devices || [];
  check("the revoked device stays listed with its revocation time", listed.length === 2
    && listed.find((entry: any) => entry.deviceId === deviceTwo)?.revokedAt === revokedAt, listed);

  response = await syncCall(`/api/sync/devices/${deviceTwo}/revoke`, deviceACookie, deviceOne, { method: "POST", body: {} });
  check("revoking twice is safe and reports the original time", response.status === 200
    && response.body?.alreadyRevoked === true && response.body?.revokedAt === revokedAt, response.body);
  response = await syncCall(`/api/sync/devices/${deviceBOne}/revoke`, deviceACookie, deviceOne, { method: "POST", body: {} });
  check("revoking an unknown device fails closed", response.status === 404 && response.body?.code === "device_not_found", response.body);
  response = await syncCall("/api/sync/devices/x/revoke", deviceACookie, deviceOne, { method: "POST", body: {} });
  check("an invalid device id is rejected", response.status === 400 && response.body?.code === "invalid_device", response.body);

  response = await syncCall("/api/sync/keyring", deviceBCookie, deviceBOne, { method: "POST", body: keyringBody(deviceBOne) });
  check("account B enrols its own device", response.status === 200, response.body);
  response = await syncCall(`/api/sync/devices/${deviceOne}/revoke`, deviceBCookie, deviceBOne, { method: "POST", body: {} });
  check("account B cannot revoke account A's device", response.status === 404, response.body);
  response = await syncCall("/api/sync/keyring", deviceACookie, deviceOne);
  check("account A's active device survived account B's attempt", (response.body?.devices || [])
    .find((entry: any) => entry.deviceId === deviceOne)?.revokedAt === null, response.body?.devices);

  response = await syncCall("/api/sync/keyring", deviceBCookie, deviceBOne, {
    method: "POST",
    body: { ...keyringBody(deviceBOne), user_id: deviceAccount.id },
  });
  check("a request cannot choose device ownership", response.status === 400 && response.body?.code === "invalid_payload", response.body);
  response = await syncCall(`/api/sync/devices/${deviceBOne}/revoke`, deviceBCookie, deviceBOne, { method: "POST", body: {} });
  check("account B can revoke its own device", response.status === 200 && response.body?.ok === true, response.body);
  check("revocation deleted no devices or records", deviceRows(deviceAccount.id).size === 2
    && deviceRows(deviceAccountB.id).size === 1
    && Array.isArray(vaultRows.get(deviceAccount.id) || []), {
    aDevices: deviceRows(deviceAccount.id).size,
    bDevices: deviceRows(deviceAccountB.id).size,
  });

  // --- sign out everywhere -------------------------------------------------
  const secondLogin = await login("lifecycle@example.test", "lifecycle password");
  const secondCookie = secondLogin.cookie;
  check("a second session exists before revocation", secondLogin.status === 200 && Boolean(secondCookie));

  response = await call("/api/auth/sign-out-everywhere", {
    method: "POST",
    headers: { Cookie: lifeCookie },
  });
  check("sign out everywhere succeeds", response.status === 200 && response.body?.ok === true, response.body);
  check("sign out everywhere clears the current cookie", /serene_session=;/i.test(response.setCookie), response.setCookie);

  response = await call("/api/auth/me", { headers: { Cookie: secondCookie } });
  check("a session on another device is revoked", response.status === 401, response.status);
  response = await call("/api/auth/me", { headers: { Cookie: lifeCookie } });
  check("the session that asked for revocation is revoked too", response.status === 401, response.status);

  // --- account deletion ---------------------------------------------------
  // No delay: a session minted immediately after the revocation cutoff must
  // still work, which is what the strict cutoff comparison is for.
  const deletionLogin = await login("lifecycle@example.test", "lifecycle password");
  const deletionCookie = deletionLogin.cookie;
  check("the account can sign in again after revocation", deletionLogin.status === 200 && Boolean(deletionCookie));

  // The account to delete has an enrolled device, so the deletion has to leave
  // nothing that could pull or re-enrol afterwards.
  const lifeDevice = "synthdelete0001";
  response = await syncCall("/api/sync/keyring", deletionCookie, lifeDevice, {
    method: "POST",
    body: keyringBody(lifeDevice),
  });
  check("the account to delete has an enrolled device", response.status === 200, response.body);

  // --- deletion authorisation and failure handling -------------------------
  const guardUser = createUser("delete-guard@example.test", "guard password", true);
  const victimUser = createUser("delete-victim@example.test", "victim password", true);
  const guardCookie = (await login("delete-guard@example.test", "guard password")).cookie;
  check("the deletion fixtures exist", Boolean(guardCookie) && users.has(guardUser.id) && users.has(victimUser.id));

  response = await call("/api/auth/account", {
    method: "DELETE",
    headers: jsonHeaders(),
    body: JSON.stringify({ confirm: "DELETE" }),
  });
  check("a signed-out deletion is rejected", response.status === 401
    && users.has(guardUser.id) && users.has(victimUser.id), response.body);

  response = await call("/api/auth/me", { headers: { Cookie: guardCookie } });
  check("merely loading the account deletes nothing", response.status === 200
    && users.has(guardUser.id) && profiles.has(guardUser.id), response.body);

  response = await call("/api/auth/account", {
    method: "DELETE",
    headers: jsonHeaders(guardCookie),
    body: JSON.stringify({
      confirm: "DELETE",
      userId: victimUser.id,
      id: victimUser.id,
      user_id: victimUser.id,
    }),
  });
  check("deletion targets the session account, not a body-supplied id", response.status === 200
    && !users.has(guardUser.id)
    && users.has(victimUser.id)
    && profiles.has(victimUser.id), response.body);
  response = await call("/api/auth/me", { headers: { Cookie: guardCookie } });
  check("the deleted caller's session is rejected", response.status === 401, response.status);

  const failureCookie = (await login("delete-victim@example.test", "victim password")).cookie;
  spendCounters.set("/rest/v1/ai_spend_counters:" + victimUser.id, [
    { scope: "user", scope_id: victimUser.id, actual_aud: "0.5" },
  ]);
  deletionFailures.add(victimUser.id);
  response = await call("/api/auth/account", {
    method: "DELETE",
    headers: jsonHeaders(failureCookie),
    body: JSON.stringify({ confirm: "DELETE" }),
  });
  check("a storage failure is reported, not hidden", response.status === 503
    && response.body?.code === "account_deletion_failed", response.body);
  check("a failed deletion leaves the account intact",
    users.has(victimUser.id) && profiles.has(victimUser.id) && wallets.has(victimUser.id));
  response = await call("/api/auth/me", { headers: { Cookie: failureCookie } });
  check("the session survives a failed deletion so it can be retried", response.status === 200, response.status);
  deletionFailures.delete(victimUser.id);
  response = await call("/api/auth/account", {
    method: "DELETE",
    headers: jsonHeaders(failureCookie),
    body: JSON.stringify({ confirm: "DELETE" }),
  });
  check("the retry deletes the account and reports it verified", response.status === 200
    && response.body?.ok === true && response.body?.verified === true, response.body);
  check("no rows survive the retried deletion",
    !users.has(victimUser.id) && !profiles.has(victimUser.id) && !wallets.has(victimUser.id));
  check("user-scoped spend counters keyed by the account id are erased",
    !spendCounters.has(`/rest/v1/ai_spend_counters:${victimUser.id}`), [...spendCounters.keys()]);

  const residualUser = createUser("delete-residual@example.test", "residual password", true);
  const residualCookie = (await login("delete-residual@example.test", "residual password")).cookie;
  stubbornProfiles.add(residualUser.id);
  response = await call("/api/auth/account", {
    method: "DELETE",
    headers: jsonHeaders(residualCookie),
    body: JSON.stringify({ confirm: "DELETE" }),
  });
  check("data left behind is reported as incomplete, never as success", response.status === 503
    && response.body?.code === "account_deletion_incomplete", response.body);
  check("the incomplete deletion still removed the sign-in", !users.has(residualUser.id), users.size);
  response = await call("/api/auth/me", { headers: { Cookie: residualCookie } });
  check("an incompletely deleted account cannot stay signed in", response.status === 401, response.status);
  stubbornProfiles.delete(residualUser.id);
  profiles.delete(residualUser.id);

  response = await call("/api/auth/account", {
    method: "DELETE",
    headers: jsonHeaders(deletionCookie),
    body: JSON.stringify({}),
  });
  check("deletion requires the typed confirmation", response.status === 400
    && response.body?.code === "confirmation_required", response.body);
  check("a refused deletion keeps the account", users.has(lifeUser.id) && profiles.has(lifeUser.id));

  response = await call("/api/auth/account", {
    method: "DELETE",
    headers: jsonHeaders(deletionCookie),
    body: JSON.stringify({ confirm: "delete" }),
  });
  check("a lowercase confirmation is refused", response.status === 400
    && users.has(lifeUser.id), response.body);

  response = await call("/api/auth/account", {
    method: "DELETE",
    headers: jsonHeaders(deletionCookie),
    body: JSON.stringify({ confirm: "DELETE" }),
  });
  check("confirmed deletion removes the account", response.status === 200
    && response.body?.ok === true && response.body?.verified === true, response.body);
  check("deletion removed the user and its rows",
    !users.has(lifeUser.id)
    && !usersByEmail.has("lifecycle@example.test")
    && !profiles.has(lifeUser.id)
    && !wallets.has(lifeUser.id)
    && !subscriptions.has(lifeUser.id),
    { users: users.size, profiles: profiles.size });

  response = await call("/api/auth/me", { headers: { Cookie: deletionCookie } });
  check("a deleted account's session is rejected", response.status === 401, response.status);
  check("the rejection also clears the dead cookie", /serene_session=;/i.test(response.setCookie), response.setCookie);

  response = await syncCall("/api/sync/pull", deletionCookie, lifeDevice);
  check("a deleted account cannot pull its encrypted records", response.status === 401, response.status);
  check("the deleted account's device rows are gone", !vaultDevices.has(lifeUser.id));

  const { deleteSupabaseAccount } = await import("../server/supabaseAuth");
  const repeat = await deleteSupabaseAccount(lifeUser.id);
  check("re-deleting an already deleted account is verified, not an error", repeat.verified === true, repeat);

  // --- signed-in password change ------------------------------------------
  const passwordUser = createUser("password@example.test", "original password", true);
  const passwordLogin = await login("password@example.test", "original password");
  const passwordCookie = passwordLogin.cookie;
  check("the password-change account signs in", passwordLogin.status === 200 && Boolean(passwordCookie), passwordLogin.body);

  response = await call("/api/auth/change-password", {
    method: "POST",
    headers: jsonHeaders(passwordCookie),
    body: JSON.stringify({ currentPassword: "wrong password", newPassword: "replacement password", confirmPassword: "replacement password" }),
  });
  check("a wrong current password is refused", response.status === 401
    && response.body?.code === "invalid_credentials", response.body);

  response = await call("/api/auth/change-password", {
    method: "POST",
    headers: jsonHeaders(passwordCookie),
    body: JSON.stringify({ currentPassword: "original password", newPassword: "replacement password", confirmPassword: "different password" }),
  });
  check("mismatched new passwords are refused", response.status === 400
    && response.body?.code === "password_mismatch", response.body);

  response = await call("/api/auth/change-password", {
    method: "POST",
    headers: jsonHeaders(passwordCookie),
    body: JSON.stringify({ currentPassword: "original password", newPassword: "short", confirmPassword: "short" }),
  });
  check("a short new password is refused", response.status === 400
    && response.body?.code === "weak_password", response.body);

  const otherDevice = await login("password@example.test", "original password");
  check("another device is signed in before the change", otherDevice.status === 200 && Boolean(otherDevice.cookie));

  response = await call("/api/auth/change-password", {
    method: "POST",
    headers: jsonHeaders(passwordCookie),
    body: JSON.stringify({ currentPassword: "original password", newPassword: "replacement password", confirmPassword: "replacement password" }),
  });
  check("the password changes with the current password", response.status === 200
    && response.body?.ok === true && Boolean(response.cookie), response.body);
  const rotatedCookie = response.cookie;

  response = await call("/api/auth/me", { headers: { Cookie: otherDevice.cookie } });
  check("another device is signed out by the change", response.status === 401, response.status);

  response = await call("/api/auth/me", { headers: { Cookie: rotatedCookie } });
  check("the caller stays signed in with a fresh session", response.status === 200
    && response.body?.user?.id === passwordUser.id, response.body);

  response = await call("/api/auth/me", { headers: { Cookie: passwordLogin.cookie } });
  check("the old session cookie is revoked", response.status === 401, response.status);

  response = await login("password@example.test", "original password");
  check("the old password no longer works", response.status === 401, response.body);
  response = await login("password@example.test", "replacement password");
  check("the new password works", response.status === 200
    && response.body?.user?.id === passwordUser.id, response.body);

  // --- administrator accounts are protected -------------------------------
  adminUsers.add(ada.id);
  const adminLogin = await login("ada@example.test", "new account password");
  response = await call("/api/auth/account", {
    method: "DELETE",
    headers: jsonHeaders(adminLogin.cookie),
    body: JSON.stringify({ confirm: "DELETE" }),
  });
  check("an administrator account cannot be self-deleted", response.status === 409
    && response.body?.code === "administrator_account_protected", response.body);
  check("the administrator account still exists", users.has(ada.id) && profiles.has(ada.id));
  adminUsers.delete(ada.id);

  // --- logout -------------------------------------------------------------
  response = await call("/api/auth/logout", {
    method: "POST",
    headers: { Cookie: freshLoginCookie },
  });
  check("logout succeeds and clears the HttpOnly session", response.status === 200
    && /serene_session=;/i.test(response.setCookie), response.setCookie);
  response = await call("/api/auth/me", { headers: { Cookie: freshLoginCookie } });
  check("the old session cannot be reused", response.status === 401, response.status);
} catch (error) {
  fail += 1;
  console.error("SUITE FAILED:", error);
} finally {
  (globalThis as any).fetch = realFetch;
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  console.log("");
  if (fail === 0) {
    console.log(`PASS ${pass} / ${pass + fail}`);
    console.log("AUTH_SUPABASE_TESTS_OK");
  } else {
    console.error(`PASS ${pass} / ${pass + fail}`);
    process.exitCode = 1;
  }
  fs.rmSync(workdir, { recursive: true, force: true });
}
