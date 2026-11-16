/**
 * Child-process probe for tests/data-dir.test.ts.
 *
 * Each run is a fresh process, so it proves that state is read back from disk
 * rather than from an in-memory cache. It never talks to Supabase: the revoked
 * session is rejected before any network call.
 *
 * Usage: tsx tests/helpers/data-dir-probe.ts <write|read|revoke|check>
 * Env:   DATA_DIR (required), PROBE_TOKEN (read mode)
 */

import fs from "fs";

const mode = process.argv[2];
const token = process.env.PROBE_TOKEN || "";
process.env.NODE_ENV = "test";
process.env.SUPABASE_AUTH_ENABLED = "true";
process.env.SUPABASE_URL = "https://probe.supabase.co";
process.env.SUPABASE_ANON_KEY = "probe-anon-key";
process.env.SUPABASE_SERVICE_ROLE_KEY = "probe-service-role-key";

const output = (value: unknown) => process.stdout.write(JSON.stringify(value));

const cookieRequest = (cookie: string) =>
  ({
    headers: { cookie },
    get(name: string) {
      return name.toLowerCase() === "cookie" ? cookie : undefined;
    },
  }) as any;

if (mode === "write") {
  const { registerAccount, createSession } = await import("../../server/auth");
  const user = await registerAccount({
    email: "persist@example.com",
    name: "Persist Probe",
    authSecret: "a".repeat(64),
  });
  output({ userId: user.id, token: createSession(user.id) });
} else if (mode === "read") {
  const { userFromRequest } = await import("../../server/auth");
  const user = userFromRequest(cookieRequest(`serene_session=${token}`));
  output({ userId: user?.id ?? null });
} else if (mode === "revoke") {
  const { setSupabaseSessionCookie, revokeSupabaseSession } = await import("../../server/supabaseAuth");
  const headers: Record<string, unknown> = {};
  const res = {
    setHeader(name: string, value: unknown) {
      headers[name.toLowerCase()] = value;
    },
  } as any;
  setSupabaseSessionCookie(res, {
    tokens: {
      accessToken: "probe-access-token",
      refreshToken: "probe-refresh-token",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
    user: {
      id: "11111111-1111-4111-8111-111111111111",
      email: "persist@example.com",
      name: "Persist Probe",
      createdAt: new Date().toISOString(),
      emailVerified: true,
    },
  });
  const setCookie = String(headers["set-cookie"] || "");
  const cookie = setCookie.split(";")[0];
  revokeSupabaseSession(cookieRequest(cookie));
  output({ cookie, file: fs.existsSync(`${process.env.DATA_DIR}/supabase-sessions.json`) });
} else if (mode === "check") {
  const { resolveSupabaseSession } = await import("../../server/supabaseAuth");
  const cookie = process.env.PROBE_COOKIE || "";
  const res = {
    setHeader() {
      /* cookie clearing is irrelevant to the assertion */
    },
  } as any;
  const user = await resolveSupabaseSession(cookieRequest(cookie), res);
  output({ revoked: user === null });
} else {
  console.error("unknown probe mode");
  process.exit(2);
}
