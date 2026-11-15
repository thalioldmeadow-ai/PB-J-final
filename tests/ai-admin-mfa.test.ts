/**
 * Administrator multi-factor authentication enforcement.
 *
 * Run with: npm run ai:admin:mfa:test
 *
 * Proves the assurance level is enforced on the server, not only in the
 * dashboard: an administrator with a verified factor must present an AAL2
 * session, a password-only session is refused, an ordinary account is still
 * refused even at AAL2, and an unknown factor state fails closed.
 */
import fs from "fs";
import os from "os";
import path from "path";
import type { AddressInfo } from "net";
import express from "express";

import {
  adminToken,
  installAdminAuthStub,
  setAdminAuthStubState,
  TEST_ORDINARY_ID,
} from "./helpers/admin-auth-stub";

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

const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "serene-admin-mfa-"));
process.chdir(workdir);
process.env.NODE_ENV = "test";
delete process.env.ADMIN_MFA_REQUIRED;

const ADMIN_TOKEN = installAdminAuthStub("mfa-suite");

const admin = await import("../server/ai/admin");

const app = express();
app.use("/api/ai/admin", express.json({ limit: "32kb" }), admin.default);
const listener = app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => listener.once("listening", () => resolve()));
const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/api/ai/admin`;

const get = async (route: string, token: string | null) => {
  const response = await fetch(`${base}${route}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  let body: any = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, code: body?.code ?? null, body };
};

// 1. Anonymous callers never reach the MFA logic.
let result = await get("/overview", null);
check("anonymous request is rejected", result.status === 401, result);

// 2. A malformed credential is rejected before any Supabase lookup.
result = await get("/overview", "not-a-jwt");
check("a non-JWT credential is rejected", result.status === 401 && result.code === "invalid_admin_credentials", result);

// 3. Grace period: no factor enrolled, enforcement off.
setAdminAuthStubState({ verifiedFactors: 0, failFactorLookup: false });
const aal1Token = adminToken("mfa-aal1");
result = await get("/overview", aal1Token);
check(
  "an unenrolled administrator can use the dashboard while enrollment is optional",
  result.status === 200,
  result,
);

// 4. Enrolled administrator with a password-only session.
setAdminAuthStubState({ verifiedFactors: 1 });
result = await get("/overview", aal1Token);
check("an enrolled administrator with AAL1 is refused", result.status === 403 && result.code === "mfa_required", result);
check(
  "the refusal explains that two-factor authentication is required",
  String(result.body?.error ?? "").includes("Two-factor"),
  result.body,
);

// 5. Same administrator after completing the challenge.
const aal2Token = adminToken("mfa-aal2", { aal: "aal2" });
result = await get("/overview", aal2Token);
check("an AAL2 administrator session is accepted", result.status === 200, result);

// 6. A protected write route is guarded by the same check, not just the overview.
const writeResponse = await fetch(`${base}/settings`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${aal1Token}` },
  body: JSON.stringify({ defaultModel: "freebuff:any" }),
});
let writeBody: any = null;
try {
  writeBody = await writeResponse.json();
} catch {
  writeBody = null;
}
check(
  "a write route also requires AAL2",
  writeResponse.status === 403 && writeBody?.code === "mfa_required",
  { status: writeResponse.status, body: writeBody },
);

// 7. Mandatory enrollment once the operator turns it on.
setAdminAuthStubState({ verifiedFactors: 0 });
process.env.ADMIN_MFA_REQUIRED = "true";
result = await get("/overview", aal1Token);
check(
  "enrollment is required when ADMIN_MFA_REQUIRED is set",
  result.status === 403 && result.code === "mfa_enrollment_required",
  result,
);
result = await get("/overview", aal2Token);
check("an already-enrolled AAL2 session still works under mandatory enrollment", result.status === 200, result);
delete process.env.ADMIN_MFA_REQUIRED;

// 8. Completing MFA never grants administrator rights.
setAdminAuthStubState({ verifiedFactors: 1 });
const ordinaryAal2 = adminToken("mfa-ordinary", { aal: "aal2", sub: TEST_ORDINARY_ID });
result = await get("/overview", ordinaryAal2);
check(
  "an ordinary account at AAL2 is still forbidden",
  result.status === 403 && result.code === "administrator_required",
  result,
);

// 9. Unknown factor state fails closed rather than being read as "no factors".
setAdminAuthStubState({ verifiedFactors: 0, failFactorLookup: true });
result = await get("/overview", aal1Token);
check(
  "an unavailable factor lookup fails closed",
  result.status === 503 && result.code === "supabase_mfa_state_unavailable",
  result,
);
result = await get("/overview", aal2Token);
check("an AAL2 session does not depend on the factor lookup", result.status === 200, result);

listener.close();

console.log(`\nPASS ${pass} / ${pass + fail}`);
if (fail > 0) process.exit(1);
