/**
 * Server-side Supabase Auth adapter.
 *
 * The browser never receives Supabase access or refresh tokens. They live in an
 * AES-GCM encrypted, HttpOnly, SameSite=Strict cookie. The encryption key is
 * derived from the server-only service-role key, so a stolen cookie file or a
 * copied cookie cannot be turned into a session without the server secret.
 *
 * Supabase is the identity provider. `public.profiles`, `public.wallets` and
 * `public.subscriptions` are created by the existing database trigger/RPC; the
 * server calls the idempotent RPC as a safety net after registration, login and
 * email verification. The browser never supplies a user id, plan, balance or
 * period.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "crypto";
import fs from "fs";
import path from "path";
import type { Request, Response as ExpressResponse } from "express";
import { dataFile, ensureDataDir } from "./dataDir";

const SESSION_COOKIE = "serene_session";
const RESET_COOKIE = "serene_reset";
const SESSION_DAYS = 30;
const RESET_SECONDS = 15 * 60;
const REVOCATION_FILE = dataFile("supabase-sessions.json");
const REFRESH_WINDOW_MS = 2 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class SupabaseAuthError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "SupabaseAuthError";
  }
}

export interface SupabaseAccountWallet {
  plan: string;
  balance: number;
  allocated: number;
  periodCreditsUsed: number;
  periodStart: string;
  periodEnd: string;
  subscriptionStatus: string;
}

export interface SupabaseAccountSubscription {
  plan: string;
  status: string;
  environment: string;
  purchasedAt: string | null;
  expiresAt: string | null;
}

export interface SupabaseAccount {
  profile: {
    id: string;
    displayName: string;
    createdAt: string;
    updatedAt: string;
  };
  subscription: SupabaseAccountSubscription | null;
  wallet: SupabaseAccountWallet | null;
}

export interface SupabaseUser {
  id: string;
  email: string;
  name: string;
  createdAt: string;
  emailVerified: boolean;
  /** Sign-in methods on this identity, such as "email" and "apple". */
  providers?: string[];
  account?: SupabaseAccount;
}

export interface SupabaseTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
}

export interface SupabaseSession {
  tokens: SupabaseTokens;
  user: SupabaseUser;
}

interface SupabaseRawUser {
  id?: unknown;
  email?: unknown;
  email_confirmed_at?: unknown;
  confirmed_at?: unknown;
  created_at?: unknown;
  user_metadata?: unknown;
  app_metadata?: unknown;
}

interface SupabaseRawSession {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  user?: unknown;
  session?: unknown;
}

interface SessionCookiePayload {
  v: 1;
  kind: "session";
  sessionId: string;
  issuedAt: number;
  userId: string;
  email: string;
  name: string;
  createdAt: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  providers?: string[];
}

interface RevocationStore {
  version: 1;
  sessions: Record<string, number>;
  users: Record<string, number>;
}

interface ResetCookiePayload {
  v: 1;
  kind: "reset";
  userId: string;
  email: string;
  accessToken: string;
  expiresAt: string;
}

/** The PKCE verifier for one Sign in with Apple round trip. */
interface AppleCookiePayload {
  v: 1;
  kind: "apple";
  verifier: string;
  expiresAt: string;
}

type SealedPayload = SessionCookiePayload | ResetCookiePayload | AppleCookiePayload;

const env = (name: string): string => (process.env[name] || "").trim();

const validConfiguredValue = (value: string): boolean =>
  Boolean(value) && !value.includes("YOUR_") && !value.includes("YOUR-");

export const supabaseAuthConfigured = (): boolean =>
  env("SUPABASE_AUTH_ENABLED").toLowerCase() === "true" &&
  validConfiguredValue(env("SUPABASE_URL")) &&
  validConfiguredValue(env("SUPABASE_ANON_KEY")) &&
  validConfiguredValue(env("SUPABASE_SERVICE_ROLE_KEY"));

const baseUrl = (): string => env("SUPABASE_URL").replace(/\/+$/, "");

const appOrigin = (req?: Request): string => {
  const configured = env("APP_ORIGIN").replace(/\/+$/, "");
  if (/^https?:\/\/[^/]+$/i.test(configured)) return configured;
  if (!req) return "";
  const forwarded = req.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const proto = forwarded || req.protocol || "http";
  const host = req.get("host") || "localhost";
  return `${proto}://${host}`.replace(/\/+$/, "");
};

export const supabaseCallbackUrl = (req: Request): string =>
  `${appOrigin(req)}/api/auth/callback`;

const requestHeaders = (service: boolean): Record<string, string> => ({
  apikey: service ? env("SUPABASE_SERVICE_ROLE_KEY") : env("SUPABASE_ANON_KEY"),
  Authorization: `Bearer ${service ? env("SUPABASE_SERVICE_ROLE_KEY") : env("SUPABASE_ANON_KEY")}`,
  "Content-Type": "application/json",
});

const safeCode = (body: any, fallback: string): string => {
  const value = body?.error_code || body?.code || body?.error || body?.msg;
  return typeof value === "string" && /^[a-zA-Z0-9_.-]{1,80}$/.test(value) ? value : fallback;
};

const upstreamMessage = (body: any): string =>
  String(body?.error_description || body?.message || body?.msg || body?.error || "");

const call = async (
  path: string,
  init: RequestInit,
  service = false,
): Promise<{ status: number; body: any }> => {
  let response: Awaited<ReturnType<typeof fetch>>;
  try {
    response = await fetch(`${baseUrl()}${path}`, {
      ...init,
      headers: { ...requestHeaders(service), ...(init.headers || {}) },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new SupabaseAuthError(
      "The account service is not available right now. Try again shortly.",
      503,
      "auth_service_unavailable",
    );
  }

  const text = await response.text();
  let body: any = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { status: response.status, body };
};

const authError = (status: number, body: any, fallback: string, code: string): SupabaseAuthError => {
  const message = upstreamMessage(body).toLowerCase();
  const errorCode =
    typeof body?.error_code === "string" ? body.error_code.toLowerCase() : "";
  if (status === 429 || errorCode === "over_email_send_rate_limit" || errorCode === "over_request_rate_limit") {
    return new SupabaseAuthError("Too many attempts. Try again later.", 429, "rate_limited");
  }
  // GoTrue rejects some syntactically plausible domains (for example the
  // reserved .test TLD) before it creates a user or sends mail. That is an
  // address problem, not an expired link, so report it as one.
  if (
    errorCode === "email_address_invalid" ||
    (message.includes("email address") && message.includes("invalid"))
  ) {
    return new SupabaseAuthError("Enter a valid email address.", 400, "email_invalid");
  }
  if (message.includes("email not confirmed") || message.includes("email_not_confirmed")) {
    return new SupabaseAuthError(
      "Verify your email before signing in. Check your inbox for the confirmation link.",
      403,
      "email_verification_required",
    );
  }
  if (message.includes("already confirmed") || message.includes("already been confirmed")) {
    return new SupabaseAuthError(
      "This email is already verified. Sign in with your account password.",
      409,
      "already_verified",
    );
  }
  if (message.includes("invalid login") || message.includes("invalid credentials")) {
    return new SupabaseAuthError("Email or password is incorrect.", 401, "invalid_credentials");
  }
  if (message.includes("already registered") || message.includes("already been registered")) {
    return new SupabaseAuthError(
      "If this email can be used, check your inbox for a verification link.",
      409,
      "email_in_use",
    );
  }
  if (message.includes("password") && (status === 400 || status === 422)) {
    // The project's password policy is a Supabase setting, not an app constant.
    // Report its real requirement instead of a minimum that may not match.
    const requirement = /at least (\d{1,3}) characters?/i.exec(upstreamMessage(body));
    return new SupabaseAuthError(
      requirement
        ? `Use a password of at least ${requirement[1]} characters.`
        : "That password is too weak. Use a longer one.",
      400,
      "weak_password",
    );
  }
  // Only token/link failures get the link wording. A generic 401 or a stray
  // "invalid" from another endpoint must not be reported as an expired link.
  const linkFailure =
    errorCode === "otp_expired" ||
    errorCode === "token_expired" ||
    errorCode === "invalid_token" ||
    status === 410 ||
    ((status === 401 || status === 400) && /\b(link|token|otp|code)\b/.test(message));
  if (linkFailure) {
    return new SupabaseAuthError(
      "That link is invalid or has expired. Request a new one.",
      401,
      "link_invalid_or_expired",
    );
  }
  return new SupabaseAuthError(fallback, status >= 500 ? 503 : 400, code);
};

const rawUser = (value: unknown): SupabaseRawUser | null =>
  value && typeof value === "object" ? (value as SupabaseRawUser) : null;

const isUuid = (value: unknown): value is string =>
  typeof value === "string" && UUID_PATTERN.test(value);

const emailOf = (user: SupabaseRawUser): string =>
  typeof user.email === "string" ? user.email.trim().toLowerCase() : "";

const metadataOf = (user: SupabaseRawUser): Record<string, unknown> =>
  user.user_metadata && typeof user.user_metadata === "object"
    ? (user.user_metadata as Record<string, unknown>)
    : {};

const isVerified = (user: SupabaseRawUser): boolean =>
  Boolean(user.email_confirmed_at || user.confirmed_at);

const displayNameOf = (user: SupabaseRawUser): string => {
  const metadata = metadataOf(user);
  // Email sign-up stores display_name. Sign in with Apple gives the name only
  // on the first authorisation, and Supabase keeps it as full_name or name.
  for (const value of [metadata.display_name, metadata.full_name, metadata.name]) {
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 80);
  }
  const email = emailOf(user);
  return (email.split("@")[0] || "Member").slice(0, 80);
};

const providersOf = (user: SupabaseRawUser): string[] => {
  const app =
    user.app_metadata && typeof user.app_metadata === "object"
      ? (user.app_metadata as Record<string, unknown>)
      : {};
  const list = Array.isArray(app.providers) ? app.providers : app.provider ? [app.provider] : [];
  return [...new Set(list.filter((value): value is string => typeof value === "string" && /^[a-z0-9_-]{1,40}$/.test(value)))];
};

const createdAtOf = (user: SupabaseRawUser): string => {
  if (typeof user.created_at === "string" && user.created_at) return user.created_at;
  return new Date().toISOString();
};

const sessionFromRaw = (raw: SupabaseRawSession): { tokens: SupabaseTokens; rawUser: SupabaseRawUser } | null => {
  const nested = raw.session && typeof raw.session === "object" ? (raw.session as SupabaseRawSession) : raw;
  const accessToken = nested.access_token;
  const refreshToken = nested.refresh_token;
  const user = rawUser(nested.user || raw.user);
  if (typeof accessToken !== "string" || !accessToken || typeof refreshToken !== "string" || !refreshToken) {
    return null;
  }
  let expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const expiresIn = Number(nested.expires_in);
  if (Number.isFinite(expiresIn) && expiresIn > 0) {
    expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
  } else {
    try {
      const payload = JSON.parse(Buffer.from(accessToken.split(".")[1] || "", "base64url").toString("utf8"));
      if (Number.isFinite(Number(payload?.exp))) {
        expiresAt = new Date(Number(payload.exp) * 1000).toISOString();
      }
    } catch {
      // Keep the one-hour fallback.
    }
  }
  return {
    tokens: { accessToken, refreshToken, expiresAt },
    rawUser: user || {},
  };
};

const userFromRaw = async (
  raw: SupabaseRawUser,
  account?: SupabaseAccount,
): Promise<SupabaseUser> => {
  if (!isUuid(raw.id)) {
    throw new SupabaseAuthError("The account service returned an invalid user.", 502, "auth_bad_response");
  }
  const email = emailOf(raw);
  if (!EMAIL_PATTERN.test(email)) {
    throw new SupabaseAuthError("The account service returned an invalid user.", 502, "auth_bad_response");
  }
  return {
    id: raw.id,
    email,
    name: account?.profile.displayName || displayNameOf(raw),
    createdAt: account?.profile.createdAt || createdAtOf(raw),
    emailVerified: isVerified(raw),
    providers: providersOf(raw),
    ...(account ? { account } : {}),
  };
};

const serviceRequest = async (path: string, init: RequestInit = {}) =>
  call(path, init, true);

const rpc = async (name: string, body: Record<string, unknown>): Promise<void> => {
  const response = await serviceRequest(`/rest/v1/rpc/${name}`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { Prefer: "return=representation" },
  });
  if (response.status < 200 || response.status >= 300) {
    throw new SupabaseAuthError(
      "Your account could not be prepared. Try again shortly.",
      503,
      "account_setup_unavailable",
    );
  }
};

const select = async (path: string): Promise<any[]> => {
  const response = await serviceRequest(path);
  if (response.status < 200 || response.status >= 300 || !Array.isArray(response.body)) {
    throw new SupabaseAuthError(
      "Your account could not be loaded. Try again shortly.",
      503,
      "account_unavailable",
    );
  }
  return response.body;
};

/** PostgREST returns at most this many rows per request unless told otherwise. */
const SELECT_PAGE_SIZE = 500;
/** A backstop so a server that ignores paging cannot loop forever. */
const SELECT_MAX_ROWS = 200_000;

/**
 * Reads every matching row, not just the first page. PostgREST caps a single
 * response (1,000 rows by default), and an unpaged read loses the excess
 * silently, which for the account export would mean a truncated download that
 * still looks successful. `path` must already carry a total order so pages
 * cannot overlap.
 */
const selectAll = async (path: string): Promise<any[]> => {
  const rows: any[] = [];
  const separator = path.includes("?") ? "&" : "?";
  for (let offset = 0; ; offset += SELECT_PAGE_SIZE) {
    const page = await select(`${path}${separator}limit=${SELECT_PAGE_SIZE}&offset=${offset}`);
    rows.push(...page);
    if (page.length < SELECT_PAGE_SIZE) return rows;
    if (rows.length >= SELECT_MAX_ROWS) {
      throw new SupabaseAuthError(
        "This account holds more data than one export can contain. Contact support to export it in parts.",
        503,
        "export_too_large",
      );
    }
  }
};

const numberValue = (value: unknown): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

export const ensureSupabaseAccount = async (user: SupabaseRawUser): Promise<SupabaseAccount> => {
  if (!isUuid(user.id)) {
    throw new SupabaseAuthError("The account service returned an invalid user.", 502, "auth_bad_response");
  }
  const name = displayNameOf(user);
  await rpc("create_profile_and_wallet", {
    p_user_id: user.id,
    p_display_name: name,
    p_age_band: null,
  });

  const id = encodeURIComponent(user.id);
  const [profiles, subscriptions, wallets] = await Promise.all([
    select(`/rest/v1/profiles?id=eq.${id}&select=id,display_name,created_at,updated_at`),
    select(
      `/rest/v1/subscriptions?user_id=eq.${id}&select=plan,status,environment,purchased_at,expires_at`,
    ),
    select(
      `/rest/v1/wallets?user_id=eq.${id}&select=plan,balance,allocated,period_credits_used,period_start,period_end,subscription_status`,
    ),
  ]);

  const profile = profiles[0];
  if (!profile || !isUuid(profile.id)) {
    throw new SupabaseAuthError(
      "Your profile could not be created. Try again shortly.",
      503,
      "profile_creation_failed",
    );
  }

  const wallet = wallets[0];
  const subscription = subscriptions[0];
  return {
    profile: {
      id: profile.id,
      displayName: String(profile.display_name || name).slice(0, 80),
      createdAt: String(profile.created_at || new Date().toISOString()),
      updatedAt: String(profile.updated_at || new Date().toISOString()),
    },
    subscription: subscription
      ? {
          plan: String(subscription.plan || "free"),
          status: String(subscription.status || "active"),
          environment: String(subscription.environment || "SANDBOX"),
          purchasedAt: subscription.purchased_at ? String(subscription.purchased_at) : null,
          expiresAt: subscription.expires_at ? String(subscription.expires_at) : null,
        }
      : null,
    wallet: wallet
      ? {
          plan: String(wallet.plan || "free"),
          balance: numberValue(wallet.balance),
          allocated: numberValue(wallet.allocated),
          periodCreditsUsed: numberValue(wallet.period_credits_used),
          periodStart: String(wallet.period_start || ""),
          periodEnd: String(wallet.period_end || ""),
          subscriptionStatus: String(wallet.subscription_status || "active"),
        }
      : null,
  };
};

const userWithAccount = async (raw: SupabaseRawUser): Promise<SupabaseUser> => {
  const account = await ensureSupabaseAccount(raw);
  return userFromRaw(raw, account);
};

const userForSession = async (
  tokens: SupabaseTokens,
  raw?: SupabaseRawUser,
): Promise<SupabaseUser> => {
  if (raw && isUuid(raw.id)) {
    if (!isVerified(raw)) {
      throw new SupabaseAuthError(
        "Verify your email before signing in. Check your inbox for the confirmation link.",
        403,
        "email_verification_required",
      );
    }
    return userWithAccount(raw);
  }

  const response = await call("/auth/v1/user", {
    method: "GET",
    headers: { Authorization: `Bearer ${tokens.accessToken}` },
  });
  if (response.status < 200 || response.status >= 300 || !rawUser(response.body)) {
    throw new SupabaseAuthError("Your session is no longer valid. Sign in again.", 401, "auth_required");
  }
  const user = rawUser(response.body)!;
  if (!isVerified(user)) {
    throw new SupabaseAuthError(
      "Verify your email before signing in. Check your inbox for the confirmation link.",
      403,
      "email_verification_required",
    );
  }
  return userWithAccount(user);
};

const refreshTokens = async (refreshToken: string): Promise<{ tokens: SupabaseTokens; user: SupabaseUser }> => {
  const response = await call("/auth/v1/token?grant_type=refresh_token", {
    method: "POST",
    body: JSON.stringify({ refresh_token: refreshToken }),
  });
  if (response.status < 200 || response.status >= 300) {
    throw authError(response.status, response.body, "Your session has expired. Sign in again.", "session_expired");
  }
  const parsed = sessionFromRaw(response.body || {});
  if (!parsed) {
    throw new SupabaseAuthError("Your session has expired. Sign in again.", 401, "session_expired");
  }
  const user = await userForSession(parsed.tokens, parsed.rawUser);
  return { tokens: parsed.tokens, user };
};

const cookieValue = (req: Request, name: string): string | undefined => {
  const cookie = req.get("cookie") || "";
  for (const part of cookie.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key !== name) continue;
    const value = rest.join("=").trim();
    if (value) return value;
  }
  return undefined;
};

const seal = (payload: SealedPayload): string => {
  const secret = env("SUPABASE_SERVICE_ROLE_KEY");
  if (!secret) throw new SupabaseAuthError("Account sessions are not configured.", 503, "auth_not_configured");
  const key = createHash("sha256").update(`serene-supabase-session-v1:${secret}`).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `s1.${Buffer.concat([iv, tag, encrypted]).toString("base64url")}`;
};

const open = (value: string | undefined): SealedPayload | null => {
  if (!value || !value.startsWith("s1.")) return null;
  try {
    const secret = env("SUPABASE_SERVICE_ROLE_KEY");
    if (!secret) return null;
    const key = createHash("sha256").update(`serene-supabase-session-v1:${secret}`).digest();
    const raw = Buffer.from(value.slice(3), "base64url");
    if (raw.length < 30) return null;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    const payload = JSON.parse(plain) as SealedPayload;
    if (payload?.v !== 1 || !("kind" in payload)) return null;
    if (payload.kind === "session") {
      if (
        typeof payload.sessionId !== "string" ||
        !/^[a-f0-9-]{36}$/i.test(payload.sessionId) ||
        !Number.isFinite(Number(payload.issuedAt)) ||
        !isUuid(payload.userId) ||
        typeof payload.email !== "string" ||
        typeof payload.name !== "string" ||
        typeof payload.accessToken !== "string" ||
        typeof payload.refreshToken !== "string" ||
        typeof payload.expiresAt !== "string"
      ) {
        return null;
      }
    } else if (payload.kind === "apple") {
      if (
        typeof payload.verifier !== "string" ||
        !/^[A-Za-z0-9_-]{43,128}$/.test(payload.verifier) ||
        !(Date.parse(payload.expiresAt) > Date.now())
      ) {
        return null;
      }
    } else if (
      payload.kind !== "reset" ||
      !isUuid(payload.userId) ||
      typeof payload.accessToken !== "string" ||
      typeof payload.expiresAt !== "string"
    ) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
};

const secureCookie = (): string => {
  const origin = appOrigin();
  return process.env.NODE_ENV === "production" || /^https:\/\//i.test(origin) ? "; Secure" : "";
};

const serializeCookie = (name: string, value: string, maxAge: number): string =>
  `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secureCookie()}`;

const sessionPayload = (tokens: SupabaseTokens, user: SupabaseUser): SessionCookiePayload => ({
  v: 1,
  kind: "session",
  sessionId: randomUUID(),
  // Revocation compares whole milliseconds. A session minted immediately after
  // "sign out everywhere" must not inherit the cutoff of the session it
  // replaces, so it is dated strictly after the account's current cutoff.
  issuedAt: Math.max(Date.now(), Number(readRevocations().users[user.id] || 0) + 1),
  userId: user.id,
  email: user.email,
  name: user.name,
  createdAt: user.createdAt,
  accessToken: tokens.accessToken,
  refreshToken: tokens.refreshToken,
  expiresAt: tokens.expiresAt,
  ...(user.providers?.length ? { providers: user.providers } : {}),
});

let revocationCache: RevocationStore | null = null;

const freshRevocations = (): RevocationStore => ({
  version: 1,
  sessions: {},
  users: {},
});

const readRevocations = (): RevocationStore => {
  if (revocationCache) return revocationCache;
  try {
    const raw = JSON.parse(fs.readFileSync(REVOCATION_FILE, "utf8")) as Partial<RevocationStore>;
    revocationCache = {
      version: 1,
      sessions:
        raw.sessions && typeof raw.sessions === "object"
          ? Object.fromEntries(
              Object.entries(raw.sessions).filter(
                ([key, value]) => /^[a-f0-9-]{36}$/i.test(key) && Number.isFinite(Number(value)),
              ),
            )
          : {},
      users:
        raw.users && typeof raw.users === "object"
          ? Object.fromEntries(
              Object.entries(raw.users).filter(
                ([key, value]) => isUuid(key) && Number.isFinite(Number(value)),
              ),
            )
          : {},
    };
  } catch {
    revocationCache = freshRevocations();
  }
  return revocationCache;
};

const writeRevocations = (store: RevocationStore): void => {
  const now = Date.now();
  for (const [key, expires] of Object.entries(store.sessions)) {
    if (Number(expires) <= now) delete store.sessions[key];
  }
  try {
    ensureDataDir();
    const temp = `${REVOCATION_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(store), { mode: 0o600 });
    fs.renameSync(temp, REVOCATION_FILE);
  } catch {
    // The in-memory record still rejects the cookie for this process lifetime.
  }
};

const sessionIsRevoked = (payload: SessionCookiePayload): boolean => {
  const store = readRevocations();
  const expires = Number(store.sessions[payload.sessionId] || 0);
  if (expires > Date.now()) return true;
  const userCutoff = Number(store.users[payload.userId] || 0);
  return Number(payload.issuedAt) <= userCutoff;
};

export const revokeSupabaseSession = (req: Request): void => {
  const payload = open(cookieValue(req, SESSION_COOKIE));
  if (!payload || payload.kind !== "session") return;
  const store = readRevocations();
  store.sessions[payload.sessionId] = Date.parse(payload.expiresAt) || Date.now() + 3_600_000;
  writeRevocations(store);
};

const revokeSupabaseUser = (userId: string, cutoff = Date.now()): void => {
  const store = readRevocations();
  store.users[userId] = Math.max(Number(store.users[userId] || 0), cutoff);
  writeRevocations(store);
};

export const setSupabaseSessionCookie = (res: ExpressResponse, session: SupabaseSession): void => {
  const payload = sessionPayload(session.tokens, session.user);
  res.setHeader("Set-Cookie", serializeCookie(SESSION_COOKIE, seal(payload), SESSION_DAYS * 86_400));
};

export const setSupabaseResetCookie = (
  res: ExpressResponse,
  tokens: SupabaseTokens,
  user: SupabaseUser,
): void => {
  const payload: ResetCookiePayload = {
    v: 1,
    kind: "reset",
    userId: user.id,
    email: user.email,
    accessToken: tokens.accessToken,
    expiresAt: tokens.expiresAt,
  };
  res.setHeader("Set-Cookie", serializeCookie(RESET_COOKIE, seal(payload), RESET_SECONDS));
};

export const clearSupabaseCookies = (res: ExpressResponse): void => {
  res.setHeader("Set-Cookie", [
    serializeCookie(SESSION_COOKIE, "", 0),
    serializeCookie(RESET_COOKIE, "", 0),
  ]);
};

const storeSessionCookie = (res: ExpressResponse, tokens: SupabaseTokens, user: SupabaseUser): void => {
  res.setHeader("Set-Cookie", serializeCookie(SESSION_COOKIE, seal(sessionPayload(tokens, user)), SESSION_DAYS * 86_400));
};

export const resolveSupabaseSession = async (
  req: Request,
  res: ExpressResponse,
): Promise<SupabaseUser | null> => {
  if (!supabaseAuthConfigured()) return null;
  const payload = open(cookieValue(req, SESSION_COOKIE));
  if (!payload || payload.kind !== "session") return null;
  if (sessionIsRevoked(payload)) {
    clearSupabaseCookies(res);
    return null;
  }

  let tokens: SupabaseTokens = {
    accessToken: payload.accessToken,
    refreshToken: payload.refreshToken,
    expiresAt: payload.expiresAt,
  };
  let user: SupabaseUser = {
    id: payload.userId,
    email: payload.email,
    name: payload.name,
    createdAt: payload.createdAt,
    emailVerified: true,
    ...(Array.isArray(payload.providers) ? { providers: payload.providers } : {}),
  };

  const expiresAt = Date.parse(payload.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt - Date.now() <= REFRESH_WINDOW_MS) {
    try {
      const refreshed = await refreshTokens(payload.refreshToken);
      tokens = refreshed.tokens;
      user = refreshed.user;
      payload.accessToken = tokens.accessToken;
      payload.refreshToken = tokens.refreshToken;
      payload.expiresAt = tokens.expiresAt;
      if (user.providers?.length) payload.providers = user.providers;
      res.setHeader(
        "Set-Cookie",
        serializeCookie(SESSION_COOKIE, seal(payload), SESSION_DAYS * 86_400),
      );
    } catch {
      clearSupabaseCookies(res);
      return null;
    }
  }
  return user;
};

const resetPayloadFromRequest = (req: Request): ResetCookiePayload | null => {
  const payload = open(cookieValue(req, RESET_COOKIE));
  return payload && payload.kind === "reset" ? payload : null;
};

export const registerSupabaseUser = async (input: {
  name: string;
  email: string;
  password: string;
  redirectTo: string;
}): Promise<{ verificationRequired: true; email: string } | SupabaseSession> => {
  const response = await call(
    `/auth/v1/signup?redirect_to=${encodeURIComponent(input.redirectTo)}`,
    {
      method: "POST",
      body: JSON.stringify({
        email: input.email,
        password: input.password,
        data: { display_name: input.name },
      }),
    },
  );

  if (response.status === 429) {
    throw new SupabaseAuthError("Too many attempts. Try again later.", 429, "rate_limited");
  }
  if (response.status === 422 || response.status === 409) {
    const message = upstreamMessage(response.body).toLowerCase();
    if (message.includes("already") || message.includes("registered")) {
      return { verificationRequired: true, email: input.email };
    }
    throw authError(
      response.status,
      response.body,
      "The account could not be created. Try again shortly.",
      "registration_failed",
    );
  }
  if (response.status < 200 || response.status >= 300) {
    throw authError(
      response.status,
      response.body,
      "The account could not be created. Try again shortly.",
      "registration_failed",
    );
  }

  const raw = rawUser(response.body?.user) || rawUser(response.body);
  if (!raw || !isUuid(raw.id)) {
    return { verificationRequired: true, email: input.email };
  }

  await ensureSupabaseAccount(raw);
  const parsed = sessionFromRaw(response.body || {});
  if (!parsed || !isVerified(raw)) {
    return { verificationRequired: true, email: input.email };
  }
  return {
    tokens: parsed.tokens,
    user: await userWithAccount(raw),
  };
};

export const loginSupabaseUser = async (input: {
  email: string;
  password: string;
}): Promise<SupabaseSession> => {
  const response = await call("/auth/v1/token?grant_type=password", {
    method: "POST",
    body: JSON.stringify({ email: input.email, password: input.password }),
  });
  if (response.status < 200 || response.status >= 300) {
    const message = upstreamMessage(response.body).toLowerCase();
    if (message.includes("email not confirmed") || message.includes("email_not_confirmed")) {
      throw new SupabaseAuthError(
        "Verify your email before signing in. Check your inbox for the confirmation link.",
        403,
        "email_verification_required",
      );
    }
    throw new SupabaseAuthError("Email or password is incorrect.", 401, "invalid_credentials");
  }
  const parsed = sessionFromRaw(response.body || {});
  if (!parsed) {
    throw new SupabaseAuthError("Email or password is incorrect.", 401, "invalid_credentials");
  }
  const user = await userForSession(parsed.tokens, parsed.rawUser);
  return { tokens: parsed.tokens, user };
};

export const verifySupabaseTokenHash = async (input: {
  tokenHash: string;
  type: string;
  redirectTo: string;
}): Promise<SupabaseSession> => {
  const response = await call(
    `/auth/v1/verify?redirect_to=${encodeURIComponent(input.redirectTo)}`,
    {
      method: "POST",
      body: JSON.stringify({ token_hash: input.tokenHash, type: input.type }),
    },
  );
  if (response.status < 200 || response.status >= 300) {
    throw authError(
      response.status,
      response.body,
      "That verification link is invalid or has expired.",
      "verification_failed",
    );
  }
  const parsed = sessionFromRaw(response.body || {});
  if (!parsed) {
    throw new SupabaseAuthError(
      "That verification link is invalid or has expired.",
      401,
      "verification_failed",
    );
  }
  const user = await userForSession(parsed.tokens, parsed.rawUser);
  return { tokens: parsed.tokens, user };
};

export const resendSupabaseVerification = async (input: {
  email: string;
  redirectTo: string;
}): Promise<void> => {
  const response = await call(
    `/auth/v1/resend?redirect_to=${encodeURIComponent(input.redirectTo)}`,
    {
      method: "POST",
      body: JSON.stringify({ type: "signup", email: input.email }),
    },
  );
  if (response.status === 429) {
    throw new SupabaseAuthError("Too many attempts. Try again later.", 429, "rate_limited");
  }
  if (response.status >= 500) {
    throw new SupabaseAuthError(
      "The email service is not available right now. Try again shortly.",
      503,
      "email_unavailable",
    );
  }
  // A missing account is intentionally indistinguishable from a sent email.
};

export const requestSupabasePasswordReset = async (input: {
  email: string;
  redirectTo: string;
}): Promise<void> => {
  const response = await call(
    `/auth/v1/recover?redirect_to=${encodeURIComponent(input.redirectTo)}`,
    {
      method: "POST",
      body: JSON.stringify({ email: input.email }),
    },
  );
  if (response.status >= 500) {
    throw new SupabaseAuthError(
      "The email service is not available right now. Try again shortly.",
      503,
      "email_unavailable",
    );
  }
  // Always return the same result, whether or not the address has an account.
};

export const resetSupabasePassword = async (req: Request, newPassword: string): Promise<void> => {
  const payload = resetPayloadFromRequest(req);
  if (!payload) {
    throw new SupabaseAuthError("That reset link is invalid or has expired.", 401, "reset_link_invalid");
  }
  const response = await call("/auth/v1/user", {
    method: "PUT",
    headers: { Authorization: `Bearer ${payload.accessToken}` },
    body: JSON.stringify({ password: newPassword }),
  });
  if (response.status < 200 || response.status >= 300) {
    throw new SupabaseAuthError(
      "That reset link is invalid or has expired.",
      401,
      "reset_link_invalid",
    );
  }
  revokeSupabaseUser(payload.userId);
  await logoutSupabase(payload.accessToken, true);
};

export const logoutSupabase = async (accessToken: string, global = false): Promise<void> => {
  try {
    await call(`/auth/v1/logout?scope=${global ? "global" : "local"}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  } catch {
    // Clearing the local cookie is still correct when Supabase is unreachable.
  }
};

export const supabaseSessionAccessToken = (req: Request): string | null => {
  const payload = open(cookieValue(req, SESSION_COOKIE));
  return payload?.kind === "session" ? payload.accessToken : null;
};

export const renameSupabaseAccount = async (userId: string, name: string): Promise<void> => {
  if (!isUuid(userId)) {
    throw new SupabaseAuthError("Account not found.", 404, "account_not_found");
  }
  const response = await serviceRequest(
    `/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}`,
    {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({ display_name: name }),
    },
  );
  if (response.status < 200 || response.status >= 300) {
    throw new SupabaseAuthError(
      "Your name could not be saved. Try again shortly.",
      503,
      "profile_update_failed",
    );
  }
};

export const hasSupabaseResetCookie = (req: Request): boolean =>
  Boolean(resetPayloadFromRequest(req));

export const clearSupabaseResetCookie = (res: ExpressResponse): void => {
  res.setHeader("Set-Cookie", serializeCookie(RESET_COOKIE, "", 0));
};

/**
 * Everything the server holds for one account, as a JSON-serialisable object.
 * The journal is included only as the ciphertext the server stores: it cannot
 * read entries, and neither can this export. List sections are paged so a large
 * account is exported in full rather than cut off at the server's row cap.
 */
export const supabaseAccountExport = async (user: {
  id: string;
  email: string;
  name: string;
  createdAt: string;
  emailVerified?: boolean;
}): Promise<Record<string, unknown>> => {
  const id = encodeURIComponent(user.id);
  // Paged reads: these sections grow with use, and a single page would drop
  // everything past the server's row cap without any error.
  const [
    profiles,
    subscriptions,
    wallets,
    transactions,
    requests,
    usage,
    usageDaily,
    vault,
    billingAliases,
    legacyImports,
  ] = await Promise.all([
      // age_band and settings are personal profile data; legacy_user_id is an
      // internal wallet link and is deliberately not exported.
      select(`/rest/v1/profiles?id=eq.${id}&select=id,display_name,age_band,settings,created_at,updated_at`),
      select(
        `/rest/v1/subscriptions?user_id=eq.${id}&select=plan,status,environment,purchased_at,expires_at,grace_period_ends_at,cancel_at_period_end,created_at,updated_at`,
      ),
      select(
        `/rest/v1/wallets?user_id=eq.${id}&select=plan,balance,allocated,period_credits_used,period_start,period_end,subscription_status,updated_at`,
      ),
      selectAll(
        `/rest/v1/credit_transactions?user_id=eq.${id}&select=id,request_id,kind,credits_delta,balance_after,metadata,created_at&order=created_at.asc,id.asc`,
      ),
      selectAll(
        `/rest/v1/credit_requests?user_id=eq.${id}&select=request_id,action,credits,status,created_at,completed_at&order=created_at.asc,id.asc`,
      ),
      selectAll(
        `/rest/v1/ai_usage_events?user_id=eq.${id}&select=request_id,provider,model,action,plan,input_tokens,output_tokens,credits,cost_usd,status,created_at&order=created_at.asc,id.asc`,
      ),
      selectAll(
        `/rest/v1/ai_usage_daily?user_id=eq.${id}&select=day,provider,model,action,plan,requests,input_tokens,output_tokens,credits,cost_usd,failures&order=day.asc,provider.asc,model.asc,action.asc,plan.asc`,
      ),
      selectAll(
        `/rest/v1/vault_records?user_id=eq.${id}&select=collection,record_id,ciphertext,revision,deleted_at,client_updated_at,created_at,updated_at&order=created_at.asc,id.asc`,
      ),
      selectAll(`/rest/v1/billing_customer_aliases?user_id=eq.${id}&select=alias,source,created_at&order=created_at.asc,alias.asc`),
      selectAll(
        `/rest/v1/legacy_credit_imports?user_id=eq.${id}&select=source_balance,imported_balance,source_allocated,source_plan,source_history_count,metadata,imported_at&order=imported_at.asc`,
      ),
    ]);

  return {
    format: "pbj-account-export-v1",
    exportedAt: new Date().toISOString(),
    account: {
      id: user.id,
      email: user.email,
      name: user.name,
      createdAt: user.createdAt,
      emailVerified: user.emailVerified === true,
    },
    profile: profiles[0] ?? null,
    subscription: subscriptions[0] ?? null,
    wallet: wallets[0] ?? null,
    creditTransactions: transactions,
    creditRequests: requests,
    aiUsageEvents: usage,
    aiUsageDaily: usageDaily,
    billingAliases,
    legacyCreditImports: legacyImports,
    vaultRecords: {
      note: "Ciphertext only. When the requesting device is unlocked, the decrypted copy is included under localData; this ciphertext cannot be read from the file on its own.",
      records: vault,
    },
  };
};

/** Administrator rights are the only thing that blocks self-service deletion. */
export const supabaseAccountIsAdministrator = async (userId: string): Promise<boolean> => {
  if (!isUuid(userId)) return false;
  const rows = await select(
    `/rest/v1/admin_users?user_id=eq.${encodeURIComponent(userId)}&select=user_id`,
  );
  return rows.length > 0;
};

/** Reads the profile row back so a 2xx from GoTrue is never the whole proof. */
const profileRowRemains = async (userId: string): Promise<boolean | null> => {
  try {
    const rows = await select(
      `/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=id`,
    );
    return rows.length > 0;
  } catch {
    return null;
  }
};

/**
 * Removes a profile row GoTrue left behind, so a retry can finish the job. The
 * profile delete cascades to the owner's wallets, subscriptions, credits,
 * usage, vault rows and the audit-log redaction trigger.
 */
const deleteResidualProfile = async (userId: string): Promise<void> => {
  try {
    await serviceRequest(`/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}`, {
      method: "DELETE",
      headers: { Prefer: "return=minimal" },
    });
  } catch {
    // The verification below reports whether the row is still there.
  }
};

/**
 * Spend and safety counters are keyed by `scope_id = user_id::text` with no
 * foreign key, so deleting the account does not cascade to them. They carry the
 * account identifier and its usage totals, so they are erased explicitly.
 */
const COUNTER_TABLES = ["ai_spend_counters", "ai_safety_daily"] as const;

const deleteUserScopedCounters = async (userId: string): Promise<void> => {
  const id = encodeURIComponent(userId);
  for (const table of COUNTER_TABLES) {
    try {
      await serviceRequest(`/rest/v1/${table}?scope=eq.user&scope_id=eq.${id}`, {
        method: "DELETE",
        headers: { Prefer: "return=minimal" },
      });
    } catch {
      // The read-back below decides whether the deletion is complete.
    }
  }
};

const userScopedCountersRemain = async (userId: string): Promise<boolean | null> => {
  const id = encodeURIComponent(userId);
  try {
    for (const table of COUNTER_TABLES) {
      const rows = await select(
        `/rest/v1/${table}?scope=eq.user&scope_id=eq.${id}&select=scope_id`,
      );
      if (rows.length > 0) return true;
    }
    return false;
  } catch {
    return null;
  }
};

export interface AccountDeletionOutcome {
  /** True only when the stored rows were read back and found gone. */
  verified: boolean;
}

/**
 * Deletes the Supabase identity. Profile, wallet, subscription, credit and
 * usage rows cascade, and the audit-log trigger redacts its references.
 *
 * A 404 means the identity is already gone, which is success for a retry. After
 * GoTrue answers, the stored rows are read back: a deletion that leaves data
 * behind raises `account_deletion_incomplete` instead of reporting success.
 */
export const deleteSupabaseAccount = async (
  userId: string,
): Promise<AccountDeletionOutcome> => {
  if (!isUuid(userId)) {
    throw new SupabaseAuthError("Account not found.", 404, "account_not_found");
  }
  if (await supabaseAccountIsAdministrator(userId)) {
    throw new SupabaseAuthError(
      "Administrator accounts cannot be deleted from the app. Use the administrator recovery and provisioning procedure.",
      409,
      "administrator_account_protected",
    );
  }
  const response = await serviceRequest(`/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
    method: "DELETE",
  });
  if (response.status !== 404 && (response.status < 200 || response.status >= 300)) {
    throw new SupabaseAuthError(
      "Your account could not be deleted right now. Try again shortly.",
      503,
      "account_deletion_failed",
    );
  }

  let remains = await profileRowRemains(userId);
  if (remains === true) {
    await deleteResidualProfile(userId);
    remains = await profileRowRemains(userId);
  }

  await deleteUserScopedCounters(userId);
  let counters = await userScopedCountersRemain(userId);
  if (counters === true) {
    await deleteUserScopedCounters(userId);
    counters = await userScopedCountersRemain(userId);
  }

  if (remains === true || counters === true) {
    throw new SupabaseAuthError(
      "Your sign-in was deleted, but some stored account data is still present. Contact support so it can be removed.",
      503,
      "account_deletion_incomplete",
    );
  }
  return { verified: remains === false && counters === false };
};

/** Sets a new password with the service role, after the caller proved the old one. */
export const setSupabasePassword = async (userId: string, password: string): Promise<void> => {
  if (!isUuid(userId)) {
    throw new SupabaseAuthError("Account not found.", 404, "account_not_found");
  }
  const response = await serviceRequest(`/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
    method: "PUT",
    body: JSON.stringify({ password }),
  });
  if (response.status >= 200 && response.status < 300) return;
  const message = upstreamMessage(response.body).toLowerCase();
  if (message.includes("password")) {
    throw new SupabaseAuthError(
      "That new password is not accepted. Use a longer one.",
      400,
      "weak_password",
    );
  }
  throw new SupabaseAuthError(
    "Your password could not be changed right now. Try again shortly.",
    503,
    "password_change_failed",
  );
};

/** Revokes every session for this account, on this device and any other. */
export const revokeAllSupabaseSessions = async (
  userId: string,
  accessToken: string | null,
): Promise<void> => {
  revokeSupabaseUser(userId, Date.now());
  if (accessToken) await logoutSupabase(accessToken, true);
};

// ------------------------------------------------------------ service access

/** Service-role request for modules that own their own tables (recovery, Apple). */
export const supabaseServiceRequest = (path: string, init: RequestInit = {}) =>
  serviceRequest(path, init);

export const isSupabaseUuid = isUuid;

// -------------------------------------------------------- Sign in with Apple

const APPLE_COOKIE = "serene_apple";
const APPLE_COOKIE_PATH = "/api/auth/apple";
const APPLE_SECONDS = 10 * 60;

/**
 * Apple sign-in is offered only when the owner has configured the Apple
 * provider in Supabase and said so with APPLE_SIGN_IN_ENABLED=true. The app
 * cannot read Supabase's provider settings with the keys it holds.
 */
export const appleSignInEnabled = (): boolean =>
  supabaseAuthConfigured() && env("APPLE_SIGN_IN_ENABLED").toLowerCase() === "true";

export const appleCallbackUrl = (req: Request): string => `${appOrigin(req)}/api/auth/apple/callback`;

/**
 * The return from Apple is a cross-site top-level navigation, so a Strict
 * cookie would not be sent with it. The verifier cookie is Lax, short-lived,
 * scoped to the Apple routes and sealed like the session cookie.
 */
const serializeAppleCookie = (value: string, maxAge: number): string =>
  `${APPLE_COOKIE}=${value}; Path=${APPLE_COOKIE_PATH}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secureCookie()}`;

export const clearAppleCookie = (res: ExpressResponse): void => {
  res.append("Set-Cookie", serializeAppleCookie("", 0));
};

/**
 * Starts the web flow. The PKCE verifier stays in a sealed cookie; only its
 * SHA-256 challenge goes to Supabase. A code returned to a browser that does
 * not hold the matching verifier cannot be exchanged, which also stops an
 * attacker from signing a victim into the attacker's account.
 */
export const startAppleSignIn = (req: Request, res: ExpressResponse): string => {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const payload: AppleCookiePayload = {
    v: 1,
    kind: "apple",
    verifier,
    expiresAt: new Date(Date.now() + APPLE_SECONDS * 1000).toISOString(),
  };
  res.append("Set-Cookie", serializeAppleCookie(seal(payload), APPLE_SECONDS));
  const params = new URLSearchParams({
    provider: "apple",
    redirect_to: appleCallbackUrl(req),
    code_challenge: challenge,
    code_challenge_method: "s256",
    scopes: "name email",
  });
  return `${baseUrl()}/auth/v1/authorize?${params.toString()}`;
};

export interface AppleSession extends SupabaseSession {
  /** Apple's own refresh token, when Supabase passes it on. Never sent to the browser. */
  appleRefreshToken: string | null;
}

const appleSessionFrom = async (body: any): Promise<AppleSession> => {
  const parsed = sessionFromRaw(body || {});
  if (!parsed) {
    throw new SupabaseAuthError("Sign in with Apple did not complete. Try again.", 401, "apple_sign_in_failed");
  }
  const user = await userForSession(parsed.tokens, parsed.rawUser);
  const appleRefreshToken =
    typeof body?.provider_refresh_token === "string" && body.provider_refresh_token
      ? body.provider_refresh_token
      : null;
  return { tokens: parsed.tokens, user, appleRefreshToken };
};

/** Finishes the web flow with the code Supabase returned and the cookie's verifier. */
export const finishAppleSignIn = async (req: Request, code: string): Promise<AppleSession> => {
  const payload = open(cookieValue(req, APPLE_COOKIE));
  if (!payload || payload.kind !== "apple") {
    throw new SupabaseAuthError("That sign-in attempt expired. Start again.", 401, "apple_state_missing");
  }
  const response = await call("/auth/v1/token?grant_type=pkce", {
    method: "POST",
    body: JSON.stringify({ auth_code: code, code_verifier: payload.verifier }),
  });
  if (response.status < 200 || response.status >= 300) {
    throw new SupabaseAuthError("Sign in with Apple did not complete. Try again.", 401, "apple_sign_in_failed");
  }
  return appleSessionFrom(response.body);
};

/**
 * Native iOS flow: the app gets an identity token from AuthenticationServices
 * (requested with the SHA-256 of `nonce`) and the server exchanges it. Supabase
 * checks Apple's signature, the audience and the nonce.
 */
export const signInWithAppleIdToken = async (input: {
  idToken: string;
  nonce: string;
}): Promise<AppleSession> => {
  const response = await call("/auth/v1/token?grant_type=id_token", {
    method: "POST",
    body: JSON.stringify({ provider: "apple", id_token: input.idToken, nonce: input.nonce }),
  });
  if (response.status < 200 || response.status >= 300) {
    throw new SupabaseAuthError("Sign in with Apple did not complete. Try again.", 401, "apple_sign_in_failed");
  }
  return appleSessionFrom(response.body);
};

/** Sets the session cookie without overwriting another cookie on the same response. */
export const appendSupabaseSessionCookie = (res: ExpressResponse, session: SupabaseSession): void => {
  res.append(
    "Set-Cookie",
    serializeCookie(SESSION_COOKIE, seal(sessionPayload(session.tokens, session.user)), SESSION_DAYS * 86_400),
  );
};
