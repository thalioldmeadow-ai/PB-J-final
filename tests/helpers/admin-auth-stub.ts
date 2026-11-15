/**
 * Test seam for administrator authentication.
 *
 * Production accepts exactly one credential: a Supabase access token whose
 * subject exists in admin_users, and (for administrators with a verified
 * factor) whose assurance level is AAL2. Tests cannot reach Supabase Auth, so
 * this helper points the server at a fake project and intercepts only the
 * upstream calls the middleware makes:
 *
 *   GET  {SUPABASE_URL}/auth/v1/user              -> the token's subject
 *   GET  {SUPABASE_URL}/rest/v1/admin_users       -> one row for a known admin
 *   GET  {SUPABASE_URL}/auth/v1/admin/users/{id}  -> that user's MFA factors
 *
 * Tokens are JWT-shaped with a JSON payload, so the middleware can read the
 * `aal` claim exactly as it does for a real Supabase session. Every other
 * request is passed to the real fetch, so a suite's own HTTP calls are
 * unaffected.
 */
export const TEST_ADMIN_ID = "11111111-1111-4111-8111-111111111111";
export const TEST_ORDINARY_ID = "22222222-2222-4222-8222-222222222222";
const STUB_BASE = "https://stub.supabase.test";

export interface AdminAuthStubOptions {
  /** Assurance level claimed by the token. Defaults to a password-only session. */
  aal?: "aal1" | "aal2";
  /** Auth user id the token belongs to. Defaults to TEST_ADMIN_ID. */
  sub?: string;
  /** Number of verified TOTP factors reported for the user. */
  verifiedFactors?: number;
  /** Simulate the factor lookup failing upstream. */
  failFactorLookup?: boolean;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const headerValue = (headers: HeadersInit | undefined, name: string): string => {
  if (!headers) return "";
  if (headers instanceof Headers) return headers.get(name) || "";
  if (Array.isArray(headers)) {
    const entry = headers.find(([key]) => key.toLowerCase() === name);
    return entry ? entry[1] : "";
  }
  const record = headers as Record<string, string>;
  const key = Object.keys(record).find((candidate) => candidate.toLowerCase() === name);
  return key ? record[key] : "";
};

const claimsFromToken = (token: string): Record<string, unknown> | null => {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const decoded = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(decoded) as Record<string, unknown>;
    return typeof parsed?.sub === "string" ? parsed : null;
  } catch {
    return null;
  }
};

/** Mint a JWT-shaped administrator token for a suite. */
export const adminToken = (label: string, options: AdminAuthStubOptions = {}): string => {
  const payload = {
    sub: options.sub ?? TEST_ADMIN_ID,
    email: options.sub === TEST_ORDINARY_ID ? "ordinary@test.local" : "admin@test.local",
    aal: options.aal ?? "aal1",
    amr:
      (options.aal ?? "aal1") === "aal2"
        ? [{ method: "password" }, { method: "totp" }]
        : [{ method: "password" }],
    label,
  };
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  return `${header}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
};

export interface AdminAuthStubState {
  verifiedFactors: number;
  failFactorLookup: boolean;
  /** False simulates an administrator removed from admin_users. */
  adminExists: boolean;
}

let stubState: AdminAuthStubState = {
  verifiedFactors: 0,
  failFactorLookup: false,
  adminExists: true,
};

/** Change what the stub reports for later requests without reinstalling it. */
export const setAdminAuthStubState = (next: Partial<AdminAuthStubState>): void => {
  stubState = { ...stubState, ...next };
};

export const installAdminAuthStub = (
  label: string,
  options: AdminAuthStubOptions = {},
): string => {
  process.env.SUPABASE_URL = STUB_BASE;
  process.env.SUPABASE_ANON_KEY = "stub-anon-key";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "stub-service-role-key";

  const token = adminToken(label, options);
  stubState = {
    verifiedFactors: options.verifiedFactors ?? 0,
    failFactorLookup: options.failFactorLookup ?? false,
    adminExists: true,
  };

  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    // Match by path, not host: several suites reassign SUPABASE_URL after this
    // helper installs, and the middleware follows the current value.
    const path = url.replace(/^https?:\/\/[^/]+/, "");

    if (path.startsWith("/auth/v1/user")) {
      const bearer = headerValue(init?.headers, "authorization").replace(/^Bearer\s+/i, "");
      const claims = claimsFromToken(bearer);
      if (!claims) return json(401, { message: "invalid token" });
      return json(200, { id: claims.sub, email: claims.email ?? null });
    }

    if (path.startsWith("/auth/v1/admin/users/")) {
      if (stubState.failFactorLookup) return json(503, { message: "unavailable" });
      const id = decodeURIComponent(path.slice("/auth/v1/admin/users/".length));
      const factors = Array.from({ length: stubState.verifiedFactors }, () => ({
        factor_type: "totp",
        status: "verified",
      }));
      return json(200, { id, factors });
    }

    if (path.startsWith("/rest/v1/admin_users")) {
      const wanted = stubState.adminExists && decodeURIComponent(url).includes(TEST_ADMIN_ID);
      return json(200, wanted ? [{ user_id: TEST_ADMIN_ID }] : []);
    }

    return original(input as RequestInfo, init);
  }) as typeof fetch;

  return token;
};
