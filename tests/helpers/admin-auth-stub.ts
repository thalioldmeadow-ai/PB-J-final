/**
 * Test seam for administrator authentication.
 *
 * Production accepts exactly one credential: a Supabase access token whose
 * subject exists in admin_users. Tests cannot reach Supabase Auth, so this
 * helper points the server at a fake project and intercepts only the two
 * upstream calls the middleware makes:
 *
 *   GET  {SUPABASE_URL}/auth/v1/user        -> the admin subject for the
 *                                              helper's token, 401 otherwise
 *   GET  {SUPABASE_URL}/rest/v1/admin_users -> one row for the admin subject
 *
 * Every other request is passed to the real fetch, so a suite's own HTTP calls
 * are unaffected.
 */
export const TEST_ADMIN_ID = "11111111-1111-4111-8111-111111111111";
const STUB_BASE = "https://stub.supabase.test";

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

export const installAdminAuthStub = (label: string): string => {
  process.env.SUPABASE_URL = STUB_BASE;
  process.env.SUPABASE_ANON_KEY = "stub-anon-key";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "stub-service-role-key";

  // The middleware only attempts Supabase verification for a JWT-shaped token.
  const token = `stub.${Buffer.from(label).toString("base64url")}.signature`;

  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    // Match by path, not host: several suites reassign SUPABASE_URL after this
    // helper installs, and the middleware follows the current value.
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    if (path.startsWith("/auth/v1/user")) {
      const bearer = headerValue(init?.headers, "authorization");
      if (bearer !== `Bearer ${token}`) return json(401, { message: "invalid token" });
      return json(200, { id: TEST_ADMIN_ID, email: "admin@test.local" });
    }
    if (path.startsWith("/rest/v1/admin_users")) {
      const wanted = decodeURIComponent(url).includes(TEST_ADMIN_ID);
      return json(200, wanted ? [{ user_id: TEST_ADMIN_ID }] : []);
    }
    return original(input as RequestInfo, init);
  }) as typeof fetch;

  return token;
};
