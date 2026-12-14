/**
 * Account recovery without email, and Sign in with Apple token revocation.
 *
 * Recovery codes
 *   Ten single-use codes per password account, shown once. The database keeps
 *   only HMAC-SHA-256(code) keyed by AUTH_SECRETS_KEY, a server-only secret, so
 *   a copy of `auth_recovery_codes` cannot be checked against guesses offline.
 *   A code plus the account's email resets the password; the server then
 *   revokes every session. Administrator accounts are never matched (they
 *   recover through the MFA recovery procedure).
 *
 * Apple tokens
 *   App Review requires apps that offer Sign in with Apple to revoke the user's
 *   Apple token when the account is deleted. The refresh token is sealed with
 *   AES-256-GCM (key derived from AUTH_SECRETS_KEY) before it is stored, and is
 *   revoked with Apple's REST API from the deletion route.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  sign,
} from "crypto";
import {
  SupabaseAuthError,
  isSupabaseUuid,
  supabaseAuthConfigured,
  supabaseServiceRequest,
} from "./supabaseAuth";

const env = (name: string): string => (process.env[name] || "").trim();

// ---------------------------------------------------------------- secrets

const authSecret = (): string => env("AUTH_SECRETS_KEY");

/** At least 32 characters; generate with `openssl rand -base64 48`. */
export const authSecretsConfigured = (): boolean => authSecret().length >= 32 && !authSecret().includes("YOUR_");

const derivedKey = (purpose: string): Buffer =>
  createHash("sha256").update(`pbj-${purpose}-v1:${authSecret()}`).digest();

// ---------------------------------------------------------- recovery codes

export const RECOVERY_CODE_COUNT = 10;
/** Unambiguous: no 0/O, 1/I/L. 31 symbols x 16 characters is about 79 bits. */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const CODE_LENGTH = 16;

export const recoveryCodesEnabled = (): boolean => supabaseAuthConfigured() && authSecretsConfigured();

const randomCode = (): string => {
  // Rejection sampling keeps every symbol equally likely (31 symbols).
  let out = "";
  while (out.length < CODE_LENGTH) {
    for (const byte of randomBytes(32)) {
      if (byte < 248) out += ALPHABET[byte % ALPHABET.length];
      if (out.length === CODE_LENGTH) break;
    }
  }
  return out;
};

const formatCode = (code: string): string => code.match(/.{1,4}/g)!.join("-");

/** Uppercases and drops spaces and dashes, so a pasted or retyped code still matches. */
export const normaliseRecoveryCode = (input: string): string | null => {
  const clean = String(input || "")
    .toUpperCase()
    .replace(/[\s-]/g, "");
  if (clean.length !== CODE_LENGTH) return null;
  for (const char of clean) if (!ALPHABET.includes(char)) return null;
  return clean;
};

export const hashRecoveryCode = (normalised: string): string =>
  createHmac("sha256", derivedKey("recovery-code")).update(normalised).digest("hex");

const unavailable = () =>
  new SupabaseAuthError(
    "Recovery codes are not available right now. Try again shortly.",
    503,
    "recovery_codes_unavailable",
  );

/** Creates a fresh set, cancelling every earlier code for this account. */
export const generateRecoveryCodes = async (userId: string): Promise<string[]> => {
  if (!recoveryCodesEnabled()) throw unavailable();
  if (!isSupabaseUuid(userId)) throw new SupabaseAuthError("Account not found.", 404, "account_not_found");
  const codes = new Set<string>();
  while (codes.size < RECOVERY_CODE_COUNT) codes.add(randomCode());
  const list = [...codes];
  const response = await supabaseServiceRequest("/rest/v1/rpc/replace_recovery_codes", {
    method: "POST",
    body: JSON.stringify({ p_user_id: userId, p_code_hashes: list.map(hashRecoveryCode) }),
  });
  if (response.status < 200 || response.status >= 300 || Number(response.body) !== RECOVERY_CODE_COUNT) {
    throw unavailable();
  }
  return list.map(formatCode);
};

export interface RecoveryCodeStatus {
  total: number;
  remaining: number;
  createdAt: string | null;
}

export const recoveryCodeStatus = async (userId: string): Promise<RecoveryCodeStatus> => {
  if (!recoveryCodesEnabled()) throw unavailable();
  const response = await supabaseServiceRequest(
    `/rest/v1/auth_recovery_codes?user_id=eq.${encodeURIComponent(userId)}&select=created_at,used_at`,
  );
  if (response.status < 200 || response.status >= 300 || !Array.isArray(response.body)) throw unavailable();
  const rows = response.body as Array<{ created_at?: string; used_at?: string | null }>;
  return {
    total: rows.length,
    remaining: rows.filter((row) => !row.used_at).length,
    createdAt: rows.map((row) => String(row.created_at || "")).sort()[0] || null,
  };
};

/**
 * Marks the code used and returns its account id, or null when the email and
 * code do not belong together, the code was already used, or the account is an
 * administrator. The database does the match and the update in one statement.
 */
export const consumeRecoveryCode = async (
  email: string,
  code: string,
): Promise<{ userId: string; codeHash: string } | null> => {
  if (!recoveryCodesEnabled()) throw unavailable();
  const normalised = normaliseRecoveryCode(code);
  if (!normalised) return null;
  const codeHash = hashRecoveryCode(normalised);
  const response = await supabaseServiceRequest("/rest/v1/rpc/consume_recovery_code", {
    method: "POST",
    body: JSON.stringify({ p_email: email, p_code_hash: codeHash }),
  });
  if (response.status < 200 || response.status >= 300) throw unavailable();
  return isSupabaseUuid(response.body) ? { userId: response.body, codeHash } : null;
};

/**
 * Puts a code back when the password could not be set after it was consumed,
 * for example because Supabase's password policy is stricter than the app's.
 * Spending a code on a failed reset would quietly leave the person with fewer.
 */
export const restoreRecoveryCode = async (userId: string, codeHash: string): Promise<void> => {
  try {
    await supabaseServiceRequest(
      `/rest/v1/auth_recovery_codes?user_id=eq.${encodeURIComponent(userId)}&code_hash=eq.${codeHash}`,
      {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ used_at: null }),
      },
    );
  } catch {
    // The person can still use another code or the email reset.
  }
};

// ------------------------------------------------------------ Apple tokens

export interface AppleRevocationConfig {
  teamId: string;
  keyId: string;
  privateKey: string;
}

const appleKey = (): AppleRevocationConfig | null => {
  const teamId = env("APPLE_TEAM_ID");
  const keyId = env("APPLE_KEY_ID");
  // Render secrets keep newlines as "\n" when pasted on one line.
  const privateKey = env("APPLE_PRIVATE_KEY").replace(/\\n/g, "\n");
  if (!/^[A-Z0-9]{10}$/.test(teamId) || !/^[A-Z0-9]{10}$/.test(keyId)) return null;
  if (!privateKey.includes("BEGIN PRIVATE KEY")) return null;
  return { teamId, keyId, privateKey };
};

/** Services ID used by the web flow, and bundle ID used by the iOS app. */
export const appleWebClientId = (): string => env("APPLE_SERVICES_ID");
export const appleNativeClientId = (): string => env("APPLE_BUNDLE_ID");

export const appleRevocationConfigured = (): boolean =>
  supabaseAuthConfigured() && authSecretsConfigured() && appleKey() !== null;

/** The short-lived ES256 client secret Apple's token and revoke endpoints expect. */
export const appleClientSecret = (clientId: string, now = Math.floor(Date.now() / 1000)): string => {
  const key = appleKey();
  if (!key) throw new SupabaseAuthError("Sign in with Apple is not configured.", 503, "apple_not_configured");
  const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: key.keyId })).toString("base64url");
  const claims = Buffer.from(
    JSON.stringify({
      iss: key.teamId,
      iat: now,
      exp: now + 300,
      aud: "https://appleid.apple.com",
      sub: clientId,
    }),
  ).toString("base64url");
  const signature = sign("sha256", Buffer.from(`${header}.${claims}`), {
    key: key.privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return `${header}.${claims}.${signature}`;
};

const APPLE_TIMEOUT_MS = 10_000;

const appleForm = async (path: string, form: Record<string, string>) => {
  const response = await fetch(`https://appleid.apple.com${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(APPLE_TIMEOUT_MS),
  });
  const text = await response.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: response.status, body };
};

/**
 * Native flow: exchanges the one-time authorization code from the iOS app for
 * Apple's refresh token. Supabase never sees this code in the native flow, so
 * this is the only way the server can later revoke the token.
 */
export const exchangeAppleAuthorizationCode = async (code: string): Promise<string | null> => {
  const clientId = appleNativeClientId();
  if (!clientId || !appleRevocationConfigured()) return null;
  try {
    const response = await appleForm("/auth/token", {
      client_id: clientId,
      client_secret: appleClientSecret(clientId),
      code,
      grant_type: "authorization_code",
    });
    const token = response.body?.refresh_token;
    return response.status === 200 && typeof token === "string" && token ? token : null;
  } catch {
    return null;
  }
};

const sealToken = (token: string): string => {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", derivedKey("apple-token"), iv);
  const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return `a1.${Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url")}`;
};

const openToken = (sealed: string): string | null => {
  try {
    if (!sealed.startsWith("a1.")) return null;
    const raw = Buffer.from(sealed.slice(3), "base64url");
    const decipher = createDecipheriv("aes-256-gcm", derivedKey("apple-token"), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
};

/** Stores (or replaces) the account's Apple refresh token, sealed. Best effort. */
export const storeAppleToken = async (userId: string, clientId: string, refreshToken: string): Promise<boolean> => {
  if (!appleRevocationConfigured() || !clientId || !isSupabaseUuid(userId)) return false;
  try {
    const response = await supabaseServiceRequest("/rest/v1/auth_apple_tokens?on_conflict=user_id", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({
        user_id: userId,
        client_id: clientId,
        refresh_token_sealed: sealToken(refreshToken),
        updated_at: new Date().toISOString(),
      }),
    });
    return response.status >= 200 && response.status < 300;
  } catch {
    return false;
  }
};

export type AppleRevocationResult = "revoked" | "none" | "failed" | "not_configured";

/**
 * Revokes the stored Apple token before the account is deleted. Deletion goes
 * ahead whatever this returns: keeping an account the person asked to delete
 * because Apple was unreachable would be the worse failure.
 */
export const revokeAppleTokenForAccount = async (userId: string): Promise<AppleRevocationResult> => {
  if (!isSupabaseUuid(userId)) return "none";
  let rows: any[] = [];
  try {
    const response = await supabaseServiceRequest(
      `/rest/v1/auth_apple_tokens?user_id=eq.${encodeURIComponent(userId)}&select=client_id,refresh_token_sealed`,
    );
    if (response.status < 200 || response.status >= 300 || !Array.isArray(response.body)) {
      return appleRevocationConfigured() ? "failed" : "not_configured";
    }
    rows = response.body;
  } catch {
    return appleRevocationConfigured() ? "failed" : "not_configured";
  }
  if (rows.length === 0) return "none";
  if (!appleRevocationConfigured()) return "not_configured";
  const token = openToken(String(rows[0].refresh_token_sealed || ""));
  const clientId = String(rows[0].client_id || "");
  if (!token || !clientId) return "failed";
  try {
    const response = await appleForm("/auth/revoke", {
      client_id: clientId,
      client_secret: appleClientSecret(clientId),
      token,
      token_type_hint: "refresh_token",
    });
    return response.status === 200 ? "revoked" : "failed";
  } catch {
    return "failed";
  }
};
