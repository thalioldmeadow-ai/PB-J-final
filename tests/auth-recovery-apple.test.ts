/**
 * Recovery codes and Sign in with Apple, through the real Express auth router.
 *
 * Supabase Auth, PostgREST and Apple's REST API are mocked at the HTTP
 * boundary. The SQL functions behind the recovery codes are tested against
 * PostgreSQL in tests/account-recovery-sql.test.ts.
 *
 * Run with: npm run auth:recovery:test
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, generateKeyPairSync, randomUUID, verify } from "node:crypto";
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

const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "pbj-auth-recovery-"));
process.chdir(workdir);
process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "https://recovery-test.supabase.co";
process.env.SUPABASE_ANON_KEY = "recovery-anon-key";
process.env.SUPABASE_SERVICE_ROLE_KEY = "recovery-service-role-key";
process.env.SUPABASE_AUTH_ENABLED = "true";
process.env.AUTH_SECRETS_KEY = "";
process.env.APPLE_SIGN_IN_ENABLED = "false";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const applePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

// ------------------------------------------------------------------ mocks

interface MockUser {
  id: string;
  email: string;
  password: string | null;
  providers: string[];
  metadata: Record<string, unknown>;
}

const users = new Map<string, MockUser>();
const byEmail = new Map<string, string>();
const profiles = new Map<string, { id: string; display_name: string }>();
const admins = new Set<string>();
const codes: Array<{ user_id: string; code_hash: string; created_at: string; used_at: string | null }> = [];
const appleTokens = new Map<string, { client_id: string; refresh_token_sealed: string }>();
const accessTokens = new Map<string, string>();
const pkceCodes = new Map<string, { userId: string; challenge: string; providerRefresh: string | null }>();
const idTokens = new Map<string, { userId: string; nonce: string }>();
const appleCalls: Array<{ path: string; form: URLSearchParams }> = [];
let appleRevokeStatus = 200;
let passwordPolicyMin = 8;
let lastAuthorize: URL | null = null;

const createUser = (email: string, password: string | null, providers: string[], metadata = {}): MockUser => {
  const user = { id: randomUUID(), email, password, providers, metadata };
  users.set(user.id, user);
  byEmail.set(email, user.id);
  return user;
};

const rawUser = (user: MockUser) => ({
  id: user.id,
  email: user.email,
  email_confirmed_at: new Date().toISOString(),
  created_at: new Date().toISOString(),
  user_metadata: user.metadata,
  app_metadata: { provider: user.providers[0], providers: user.providers },
});

const session = (user: MockUser, extra: Record<string, unknown> = {}) => {
  const access = `access-${randomUUID()}`;
  accessTokens.set(access, user.id);
  return { access_token: access, refresh_token: `refresh-${randomUUID()}`, expires_in: 3600, user: rawUser(user), ...extra };
};

const json = (status: number, payload: unknown) =>
  new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
const none = (status = 204) => new Response(null, { status });
const eq = (url: URL, name: string) => (url.searchParams.get(name) || "").replace(/^eq\./, "");

const realFetch = globalThis.fetch;
(globalThis as any).fetch = async (input: any, init?: any): Promise<Response> => {
  const rawUrl = typeof input === "string" ? input : input?.url || "";
  const method = String(init?.method || "GET").toUpperCase();

  if (rawUrl.startsWith("https://appleid.apple.com/")) {
    const url = new URL(rawUrl);
    const form = new URLSearchParams(String(init?.body || ""));
    appleCalls.push({ path: url.pathname, form });
    if (url.pathname === "/auth/token") {
      return form.get("code") === "good-native-code"
        ? json(200, { refresh_token: "apple-native-refresh", access_token: "a", id_token: "i" })
        : json(400, { error: "invalid_grant" });
    }
    if (url.pathname === "/auth/revoke") return none(appleRevokeStatus);
    return json(404, {});
  }

  if (!rawUrl.startsWith(process.env.SUPABASE_URL!)) return realFetch(input, init);
  const url = new URL(rawUrl);
  let body: any = {};
  try {
    body = init?.body ? JSON.parse(String(init.body)) : {};
  } catch {
    body = {};
  }
  const p = url.pathname;
  const grant = url.searchParams.get("grant_type");

  if (p === "/auth/v1/token" && grant === "password") {
    const user = users.get(byEmail.get(String(body.email)) || "");
    if (!user || user.password === null || user.password !== body.password) {
      return json(400, { error_code: "invalid_grant", msg: "Invalid login credentials" });
    }
    return json(200, session(user));
  }
  if (p === "/auth/v1/token" && grant === "pkce") {
    const entry = pkceCodes.get(String(body.auth_code));
    const challenge = createHash("sha256").update(String(body.code_verifier || "")).digest("base64url");
    if (!entry || entry.challenge !== challenge) return json(400, { msg: "invalid flow state" });
    pkceCodes.delete(String(body.auth_code));
    const user = users.get(entry.userId)!;
    return json(200, session(user, entry.providerRefresh ? { provider_refresh_token: entry.providerRefresh } : {}));
  }
  if (p === "/auth/v1/token" && grant === "id_token") {
    const entry = idTokens.get(String(body.id_token));
    if (!entry || body.provider !== "apple" || entry.nonce !== body.nonce) {
      return json(400, { msg: "Bad ID token" });
    }
    return json(200, session(users.get(entry.userId)!));
  }
  if (p === "/auth/v1/logout") return none();
  if (p.startsWith("/auth/v1/admin/users/")) {
    const id = decodeURIComponent(p.split("/").pop() || "");
    const user = users.get(id);
    if (!user) return json(404, {});
    if (method === "PUT") {
      if (String(body.password || "").length < passwordPolicyMin) {
        return json(422, { msg: `Password should be at least ${passwordPolicyMin} characters` });
      }
      user.password = body.password;
      return json(200, rawUser(user));
    }
    if (method === "DELETE") {
      users.delete(id);
      byEmail.delete(user.email);
      profiles.delete(id);
      appleTokens.delete(id);
      for (let i = codes.length - 1; i >= 0; i -= 1) if (codes[i].user_id === id) codes.splice(i, 1);
      return json(200, {});
    }
  }

  if (p === "/rest/v1/rpc/create_profile_and_wallet") {
    if (!profiles.has(body.p_user_id)) {
      profiles.set(body.p_user_id, { id: body.p_user_id, display_name: body.p_display_name });
    }
    return none();
  }
  if (p === "/rest/v1/profiles") {
    const id = eq(url, "id");
    if (method === "PATCH") {
      const row = profiles.get(id);
      if (row) row.display_name = body.display_name;
      return json(200, row ? [row] : []);
    }
    const row = profiles.get(id);
    return json(200, row ? [{ ...row, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }] : []);
  }
  if (p === "/rest/v1/wallets" || p === "/rest/v1/subscriptions") return json(200, []);
  if (p === "/rest/v1/admin_users") return json(200, admins.has(eq(url, "user_id")) ? [{ user_id: eq(url, "user_id") }] : []);
  if (p === "/rest/v1/ai_spend_counters" || p === "/rest/v1/ai_safety_daily") {
    return method === "DELETE" ? none() : json(200, []);
  }

  if (p === "/rest/v1/rpc/replace_recovery_codes") {
    const hashes: string[] = body.p_code_hashes;
    if (!users.has(body.p_user_id) || hashes.length !== 10 || hashes.some((h) => !/^[0-9a-f]{64}$/.test(h))) {
      return json(400, { message: "bad" });
    }
    for (let i = codes.length - 1; i >= 0; i -= 1) if (codes[i].user_id === body.p_user_id) codes.splice(i, 1);
    for (const code_hash of hashes) {
      codes.push({ user_id: body.p_user_id, code_hash, created_at: new Date().toISOString(), used_at: null });
    }
    return json(200, 10);
  }
  if (p === "/rest/v1/rpc/consume_recovery_code") {
    const userId = byEmail.get(String(body.p_email).trim().toLowerCase());
    const row = codes.find((c) => c.user_id === userId && c.code_hash === body.p_code_hash && !c.used_at);
    if (!row || !userId || admins.has(userId)) return json(200, null);
    row.used_at = new Date().toISOString();
    return json(200, userId);
  }
  if (p === "/rest/v1/auth_recovery_codes") {
    const userId = eq(url, "user_id");
    if (method === "PATCH") {
      const hash = eq(url, "code_hash");
      for (const row of codes) if (row.user_id === userId && row.code_hash === hash) row.used_at = body.used_at;
      return none();
    }
    return json(
      200,
      codes.filter((c) => c.user_id === userId).map(({ created_at, used_at }) => ({ created_at, used_at })),
    );
  }
  if (p === "/rest/v1/auth_apple_tokens") {
    if (method === "POST") {
      appleTokens.set(body.user_id, { client_id: body.client_id, refresh_token_sealed: body.refresh_token_sealed });
      return none(201);
    }
    const row = appleTokens.get(eq(url, "user_id"));
    return json(200, row ? [row] : []);
  }

  return json(500, { message: `unexpected mocked request: ${method} ${p}` });
};

const authRouter = await import("../server/auth");
const recovery = await import("../server/accountRecovery");
const app = express();
app.use("/api/auth", express.json({ limit: "32kb" }), authRouter.default);
const listener = app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => listener.once("listening", () => resolve()));
const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
process.env.APP_ORIGIN = base;

const call = async (route: string, init: RequestInit & { cookie?: string } = {}) => {
  const { cookie, ...rest } = init;
  const response = await realFetch(`${base}${route}`, {
    ...rest,
    redirect: "manual",
    headers: {
      ...(rest.body ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
  });
  let body: any = null;
  if ((response.headers.get("content-type") || "").includes("application/json")) body = await response.json();
  const cookies = response.headers.getSetCookie();
  return { status: response.status, body, location: response.headers.get("location") || "", cookies };
};
const cookieNamed = (cookies: string[], name: string) =>
  cookies.find((c) => c.startsWith(`${name}=`) && !c.startsWith(`${name}=;`))?.split(";")[0] || "";
const post = (route: string, body: unknown, cookie?: string) =>
  call(route, { method: "POST", body: JSON.stringify(body), cookie });
const login = async (email: string, password: string) =>
  cookieNamed((await post("/api/auth/login", { email, password })).cookies, "serene_session");

try {
  // --------------------------------------------------------- not configured
  let response = await call("/api/auth/config");
  check("config hides both features until they are configured",
    response.body?.apple === false && response.body?.recoveryCodes === false, response.body);
  response = await post("/api/auth/recover-with-code", { email: "a@example.com", code: "x", password: "longenough1" });
  check("recovery route refuses without AUTH_SECRETS_KEY", response.status === 503, response.body);
  response = await call("/api/auth/apple/start");
  check("Apple start refuses without the flag",
    response.status === 302 && response.location.includes("status=error") && response.location.includes("apple_not_configured"),
    response.location);

  process.env.AUTH_SECRETS_KEY = "test-secret-that-is-long-enough-for-hmac-keys-0123456789";
  process.env.APPLE_SIGN_IN_ENABLED = "true";
  response = await call("/api/auth/config");
  check("config reports both features once configured",
    response.body?.apple === true && response.body?.recoveryCodes === true, response.body);

  // ------------------------------------------------------- recovery codes
  check("code normalisation accepts lower case, spaces and dashes",
    recovery.normaliseRecoveryCode(" abcd-efgh 2345-6789 ") === "ABCDEFGH23456789");
  check("code normalisation rejects ambiguous characters and wrong lengths",
    recovery.normaliseRecoveryCode("ABCD-EFGH-2345-678O") === null &&
      recovery.normaliseRecoveryCode("ABCD-EFGH-2345") === null);

  const ada = createUser("ada@example.com", "original password", ["email"], { display_name: "Ada" });
  let adaCookie = await login("ada@example.com", "original password");
  check("password user can sign in", Boolean(adaCookie));

  response = await call("/api/auth/recovery-codes");
  check("recovery status needs a session", response.status === 401);
  response = await call("/api/auth/recovery-codes", { cookie: adaCookie });
  check("a new account has no codes yet", response.body?.enabled === true && response.body?.total === 0, response.body);

  response = await post("/api/auth/recovery-codes", {}, adaCookie);
  check("generating codes needs the current password", response.status === 400 && response.body?.code === "current_password_required", response.body);
  response = await post("/api/auth/recovery-codes", { currentPassword: "wrong password" }, adaCookie);
  check("a wrong current password is refused", response.status === 401 && response.body?.code === "invalid_credentials", response.body);
  check("no codes are stored after refusals", codes.length === 0);

  response = await post("/api/auth/recovery-codes", { currentPassword: "original password" }, adaCookie);
  const first: string[] = response.body?.codes || [];
  check("ten codes are returned once", response.status === 200 && first.length === 10, response.body);
  check("codes are 4x4 groups from the unambiguous alphabet",
    first.every((code) => /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}(-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}){3}$/.test(code)), first);
  check("codes are distinct", new Set(first).size === 10);
  check("only HMAC hashes are stored, never the codes",
    codes.length === 10 && codes.every((row) => /^[0-9a-f]{64}$/.test(row.code_hash)) &&
      !JSON.stringify(codes).includes(first[0].replace(/-/g, "")), codes.slice(0, 1));
  check("the stored hash is not a plain SHA-256 of the code",
    !codes.some((row) => row.code_hash === createHash("sha256").update(first[0].replace(/-/g, "")).digest("hex")));

  response = await call("/api/auth/recovery-codes", { cookie: adaCookie });
  check("status reports ten remaining", response.body?.total === 10 && response.body?.remaining === 10, response.body);

  response = await post("/api/auth/recovery-codes", { currentPassword: "original password" }, adaCookie);
  const second: string[] = response.body?.codes || [];
  check("regenerating replaces the whole set", codes.length === 10 && second.length === 10 && second[0] !== first[0]);

  response = await post("/api/auth/recover-with-code", {
    email: "ada@example.com", code: first[0], password: "brand new password", confirmPassword: "brand new password",
  });
  check("a code from a replaced set no longer works", response.status === 401 && response.body?.code === "recovery_code_invalid", response.body);

  response = await post("/api/auth/recover-with-code", {
    email: "nobody@example.com", code: second[0], password: "brand new password",
  });
  const unknownMessage = response.body?.error;
  check("an unknown email gets the same answer as a wrong code",
    response.status === 401 && response.body?.code === "recovery_code_invalid" && unknownMessage === (await post("/api/auth/recover-with-code", {
      email: "ada@example.com", code: "2222-2222-2222-2222", password: "brand new password",
    })).body?.error);

  response = await post("/api/auth/recover-with-code", { email: "ada@example.com", code: second[0], password: "short" });
  check("a weak new password is refused before a code is spent",
    response.status === 400 && codes.every((row) => !row.used_at), response.body);
  response = await post("/api/auth/recover-with-code", {
    email: "ada@example.com", code: second[0], password: "brand new password", confirmPassword: "different password",
  });
  check("mismatched confirmation is refused before a code is spent",
    response.status === 400 && response.body?.code === "password_mismatch" && codes.every((row) => !row.used_at));

  passwordPolicyMin = 30;
  response = await post("/api/auth/recover-with-code", {
    email: "ada@example.com", code: second[0], password: "brand new password",
  });
  check("when Supabase rejects the password, the code is given back",
    response.status === 400 && response.body?.code === "weak_password" && codes.every((row) => !row.used_at), response.body);
  passwordPolicyMin = 8;

  response = await post("/api/auth/recover-with-code", {
    email: "  ADA@example.com ", code: second[0].toLowerCase().replace(/-/g, " "), password: "brand new password",
  });
  check("a valid code resets the password", response.status === 200 && users.get(ada.id)?.password === "brand new password", response.body);
  check("the reply says how many codes are left", response.body?.remaining === 9 && /9 recovery codes left/.test(response.body?.message), response.body);
  response = await call("/api/auth/me", { cookie: adaCookie });
  check("the reset signs out existing sessions", response.status === 401, response.status);
  response = await post("/api/auth/recover-with-code", {
    email: "ada@example.com", code: second[0], password: "another new password",
  });
  check("a used code cannot be used again", response.status === 401 && users.get(ada.id)?.password === "brand new password");

  adaCookie = await login("ada@example.com", "brand new password");
  check("the new password signs in", Boolean(adaCookie));

  const admin = createUser("admin@example.com", "admin password", ["email"]);
  const adminCookie = await login("admin@example.com", "admin password");
  admins.add(admin.id);
  response = await post("/api/auth/recovery-codes", { currentPassword: "admin password" }, adminCookie);
  check("administrators cannot create recovery codes", response.status === 409 && response.body?.code === "administrator_account_protected", response.body);

  const target = createUser("target@example.com", "target password", ["email"]);
  const targetCookie = await login("target@example.com", "target password");
  const targetCodes: string[] = (await post("/api/auth/recovery-codes", { currentPassword: "target password" }, targetCookie)).body?.codes || [];
  let limited = false;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const guess = await post("/api/auth/recover-with-code", {
      email: "target@example.com", code: `2222-2222-2222-${String(2222 + attempt).slice(-4).replace(/[01]/g, "2")}`,
      password: "attacker password",
    });
    if (guess.status === 429) limited = true;
  }
  check("guessing codes for one email is rate limited", limited);
  response = await post("/api/auth/recover-with-code", {
    email: "target@example.com", code: targetCodes[0], password: "owner new password",
  });
  check("while limited, even a correct code waits", response.status === 429 && users.get(target.id)?.password === "target password");

  // ----------------------------------------------------- Apple, web flow
  response = await call("/api/auth/apple/start");
  const appleCookie = cookieNamed(response.cookies, "serene_apple");
  const appleSetCookie = response.cookies.find((c) => c.startsWith("serene_apple=")) || "";
  check("start redirects to Supabase's Apple authorize endpoint", response.status === 302 &&
    response.location.startsWith(`${process.env.SUPABASE_URL}/auth/v1/authorize?`), response.location);
  lastAuthorize = new URL(response.location);
  check("the redirect uses PKCE S256 and the Apple callback",
    lastAuthorize.searchParams.get("provider") === "apple" &&
      lastAuthorize.searchParams.get("code_challenge_method") === "s256" &&
      /^[A-Za-z0-9_-]{43}$/.test(lastAuthorize.searchParams.get("code_challenge") || "") &&
      lastAuthorize.searchParams.get("redirect_to") === `${base}/api/auth/apple/callback`,
    lastAuthorize.toString());
  check("the verifier cookie is sealed, HttpOnly, Lax and scoped to the Apple routes",
    appleCookie.startsWith("serene_apple=s1.") && /HttpOnly/.test(appleSetCookie) &&
      /SameSite=Lax/.test(appleSetCookie) && /Path=\/api\/auth\/apple/.test(appleSetCookie), appleSetCookie);
  check("the verifier itself never appears in the redirect", !response.location.includes(appleCookie.split("=")[1]));

  const grace = createUser("grace@privaterelay.appleid.com", null, ["apple"], { full_name: "Grace Hopper" });
  pkceCodes.set("web-code-0001", {
    userId: grace.id,
    challenge: lastAuthorize.searchParams.get("code_challenge")!,
    providerRefresh: "apple-web-refresh",
  });

  response = await call("/api/auth/apple/callback?code=web-code-0001");
  check("a callback without the verifier cookie fails safely",
    response.status === 302 && /status=error/.test(response.location) && /expired/.test(response.location) &&
      !cookieNamed(response.cookies, "serene_session"), response.location);

  const other = await call("/api/auth/apple/start");
  response = await call("/api/auth/apple/callback?code=web-code-0001", { cookie: cookieNamed(other.cookies, "serene_apple") });
  check("a code from another browser's attempt cannot be exchanged",
    /status=error/.test(response.location) && !cookieNamed(response.cookies, "serene_session"), response.location);

  response = await call("/api/auth/apple/callback?code=web-code-0001", { cookie: appleCookie });
  const graceCookie = cookieNamed(response.cookies, "serene_session");
  check("the matching browser finishes sign-in", response.status === 302 && response.location === "/#/auth/apple?status=success" && Boolean(graceCookie), response);
  check("the callback sets the session and clears the verifier in one response",
    response.cookies.some((c) => c.startsWith("serene_apple=;")) && /SameSite=Strict/.test(response.cookies.find((c) => c.startsWith("serene_session=")) || ""), response.cookies);
  response = await call("/api/auth/me", { cookie: graceCookie });
  check("the Apple user is signed in with the name Apple gave", response.status === 200 &&
    response.body?.user?.id === grace.id && response.body?.user?.name === "Grace Hopper", response.body);
  check("the session reports the Apple provider", JSON.stringify(response.body?.user?.providers) === JSON.stringify(["apple"]), response.body?.user);
  check("an Apple refresh token is not stored while revocation is not configured", appleTokens.size === 0);

  response = await call("/api/auth/apple/callback?error=user_cancelled_authorize");
  check("cancelling on Apple's sheet returns a calm reason", /reason=cancelled/.test(response.location), response.location);

  // Revocation configured from here.
  process.env.APPLE_TEAM_ID = "TEAMID1234";
  process.env.APPLE_KEY_ID = "KEYID56789";
  process.env.APPLE_PRIVATE_KEY = applePem.replace(/\n/g, "\\n");
  process.env.APPLE_SERVICES_ID = "app.pbj.web";
  process.env.APPLE_BUNDLE_ID = "app.pbj.ios";

  const secret = recovery.appleClientSecret("app.pbj.web", 1_800_000_000);
  const [h, c, s] = secret.split(".");
  const claims = JSON.parse(Buffer.from(c, "base64url").toString());
  check("the Apple client secret is an ES256 JWT for the right team, key and client",
    JSON.parse(Buffer.from(h, "base64url").toString()).kid === "KEYID56789" &&
      claims.iss === "TEAMID1234" && claims.sub === "app.pbj.web" && claims.aud === "https://appleid.apple.com" &&
      claims.exp - claims.iat === 300 &&
      verify("sha256", Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url")),
    claims);

  const linus = createUser("linus@example.com", null, ["apple"], { full_name: "Linus" });
  const start = await call("/api/auth/apple/start");
  pkceCodes.set("web-code-0002", {
    userId: linus.id,
    challenge: new URL(start.location).searchParams.get("code_challenge")!,
    providerRefresh: "apple-web-refresh-linus",
  });
  response = await call("/api/auth/apple/callback?code=web-code-0002", { cookie: cookieNamed(start.cookies, "serene_apple") });
  const linusCookie = cookieNamed(response.cookies, "serene_session");
  const stored = appleTokens.get(linus.id);
  check("with revocation configured, Apple's refresh token is stored sealed",
    Boolean(linusCookie) && stored?.client_id === "app.pbj.web" && stored.refresh_token_sealed.startsWith("a1.") &&
      !stored.refresh_token_sealed.includes("apple-web-refresh-linus"), stored);

  // ---------------------------------------------------- Apple, native flow
  const ken = createUser("ken@privaterelay.appleid.com", null, ["apple"], {});
  idTokens.set("native-id-token-for-ken-0123456789", { userId: ken.id, nonce: "nonce-0123456789abcdef" });
  response = await post("/api/auth/apple/native", { idToken: "native-id-token-for-ken-0123456789", nonce: "wrong-nonce-0123456789" });
  check("a wrong nonce is refused", response.status === 401 && response.body?.code === "apple_sign_in_failed", response.body);
  response = await post("/api/auth/apple/native", { idToken: "short", nonce: "nonce-0123456789abcdef" });
  check("a malformed identity token is refused", response.status === 400, response.body);
  appleCalls.length = 0;
  response = await post("/api/auth/apple/native", {
    idToken: "native-id-token-for-ken-0123456789",
    nonce: "nonce-0123456789abcdef",
    authorizationCode: "good-native-code",
    name: "Ken Thompson",
  });
  const kenCookie = cookieNamed(response.cookies, "serene_session");
  check("the native route signs in and keeps Apple's first-time name",
    response.status === 200 && Boolean(kenCookie) && response.body?.user?.name === "Ken Thompson" &&
      profiles.get(ken.id)?.display_name === "Ken Thompson", response.body);
  check("the native authorization code is exchanged with the bundle ID",
    appleCalls.some((call) => call.path === "/auth/token" && call.form.get("client_id") === "app.pbj.ios" &&
      call.form.get("grant_type") === "authorization_code"), appleCalls.map((c) => c.path));
  check("the native refresh token is stored sealed under the bundle ID",
    appleTokens.get(ken.id)?.client_id === "app.pbj.ios" && !appleTokens.get(ken.id)?.refresh_token_sealed.includes("apple-native-refresh"));
  check("the browser never receives an Apple token", !JSON.stringify(response.body).includes("apple-native-refresh"));

  response = await post("/api/auth/recovery-codes", { currentPassword: "anything" }, kenCookie);
  check("an Apple-only account cannot mint recovery codes without a password", response.status === 401, response.body);

  // ----------------------------------------------------- deletion revokes
  appleCalls.length = 0;
  response = await call("/api/auth/account", { method: "DELETE", body: JSON.stringify({ confirm: "DELETE" }), cookie: kenCookie });
  const revoke = appleCalls.find((call) => call.path === "/auth/revoke");
  check("deleting an Apple account revokes its token first", response.status === 200 && response.body?.apple === "revoked" &&
    revoke?.form.get("token") === "apple-native-refresh" && revoke?.form.get("client_id") === "app.pbj.ios" &&
    revoke?.form.get("token_type_hint") === "refresh_token", { body: response.body, form: revoke && Object.fromEntries(revoke.form) });
  check("the account and its stored token are gone", !users.has(ken.id) && !appleTokens.has(ken.id));

  appleRevokeStatus = 500;
  response = await call("/api/auth/account", { method: "DELETE", body: JSON.stringify({ confirm: "DELETE" }), cookie: linusCookie });
  check("an Apple outage does not block deletion, and says so",
    response.status === 200 && response.body?.apple === "failed" && !users.has(linus.id), response.body);
  appleRevokeStatus = 200;

  appleCalls.length = 0;
  response = await call("/api/auth/account", { method: "DELETE", body: JSON.stringify({ confirm: "DELETE" }), cookie: adaCookie });
  check("a password account is deleted without calling Apple",
    response.status === 200 && response.body?.apple === "none" && appleCalls.length === 0, response.body);
  check("its recovery codes go with it", !codes.some((row) => row.user_id === ada.id));
} catch (error) {
  fail += 1;
  console.error("FAIL  unexpected error", error);
} finally {
  listener.close();
  fs.rmSync(workdir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
