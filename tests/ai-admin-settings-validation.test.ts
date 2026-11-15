/**
 * Administrator settings validation, mutation protection and lifecycle.
 *
 * Run with: npm run ai:admin:settings:test
 *
 * Proves that unknown keys, wrong types and out-of-range values are refused
 * before anything is written, that a rejected change leaves the store and the
 * audit log accurate, that bursts are limited per administrator, and that
 * removing the admin_users row revokes a still-valid session immediately.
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

const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "serene-admin-settings-"));
process.chdir(workdir);
process.env.NODE_ENV = "test";
process.env.FREEBUFF_API_KEY = "test-freebuff-key";
process.env.FREEBUFF_MODEL = "test-model";
process.env.FREEBUFF_MODELS = "test-model";
delete process.env.ADMIN_MUTATION_LIMIT;
delete process.env.ADMIN_MFA_REQUIRED;

const ADMIN_TOKEN = installAdminAuthStub("settings-suite");

const admin = await import("../server/ai/admin");
const credits = await import("../server/ai/credits");
const { resetAdminRateLimit } = await import("../server/security/adminRateLimit");

const app = express();
app.use("/api/ai/admin", express.json({ limit: "32kb" }), admin.default);
const listener = app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => listener.once("listening", () => resolve()));
const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/api/ai/admin`;

const post = async (route: string, body: unknown, token = ADMIN_TOKEN) => {
  const response = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  let json: any = null;
  try {
    json = await response.json();
  } catch {
    json = null;
  }
  return { status: response.status, code: json?.code ?? null, body: json, headers: response.headers };
};

const get = async (route: string, token = ADMIN_TOKEN) => {
  const response = await fetch(`${base}${route}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return { status: response.status, body: await response.json().catch(() => null) };
};

const auditFile = path.join(workdir, "data", "admin-audit.json");
const auditEntries = (): any[] => {
  try {
    return (JSON.parse(fs.readFileSync(auditFile, "utf8")).entries as any[]) ?? [];
  } catch {
    return [];
  }
};

const actionCost = (key: string): number =>
  credits.creditOverview().config.actions.find((entry: any) => entry.key === key)?.cost ?? -1;

// --- /credits/settings ----------------------------------------------------

let result = await post("/credits/settings", { actions: { simple_message: { cost: 3 } }, plans: {} });
check("a valid credit cost change is accepted", result.status === 200, result.body);
check("the accepted cost is stored", actionCost("simple_message") === 3, actionCost("simple_message"));

const costBeforeUnknown = actionCost("simple_message");
result = await post("/credits/settings", { actions: { simple_message: { cost: 42 } }, plans: {}, mystery: true });
check(
  "the unknown key returns unknown_settings_key",
  result.status === 400 && result.code === "unknown_settings_key",
  result.body,
);
check(
  "the refused change did not touch the stored value",
  actionCost("simple_message") === costBeforeUnknown,
  actionCost("simple_message"),
);

result = await post("/credits/settings", { actions: { not_a_real_action: { cost: 4 } }, plans: {} });
check("an unknown credit action is refused", result.status === 400 && result.code === "unknown_settings_key", result.body);

result = await post("/credits/settings", { actions: { simple_message: { cost: "five" } }, plans: {} });
check("a non-numeric cost is refused", result.status === 400 && result.code === "setting_out_of_range", result.body);

result = await post("/credits/settings", { actions: { simple_message: { cost: 999_999 } }, plans: {} });
check("an out-of-range cost is refused", result.status === 400 && result.code === "setting_out_of_range", result.body);

result = await post("/credits/settings", { actions: {}, plans: { free: { creditsPerPeriod: 100, sneaky: 1 } } });
check("an unknown plan field is refused", result.status === 400 && result.code === "unknown_settings_key", result.body);

result = await post("/credits/settings", { actions: {}, plans: { enterprise: { creditsPerPeriod: 10 } } });
check("an unknown credit plan is refused", result.status === 400 && result.code === "unknown_settings_key", result.body);

result = await post("/credits/settings", { actions: {}, plans: { plus: { periodDays: 0 } } });
check("an out-of-range plan period is refused", result.status === 400 && result.code === "setting_out_of_range", result.body);

result = await post("/credits/settings", [1, 2, 3]);
check("a non-object body is refused", result.status === 400 && result.code === "bad_credit_settings", result.body);

result = await post("/credits/settings", {});
check("an empty settings body is refused", result.status === 400 && result.code === "no_credit_changes", result.body);

check(
  "a successful credit change is audited as the Supabase administrator",
  auditEntries().some(
    (entry) =>
      entry.action === "credits.settings.change" &&
      entry.success === true &&
      entry.actorId === "11111111-1111-4111-8111-111111111111",
  ),
  auditEntries().slice(0, 2),
);
check(
  "a rejected credit change is audited as a failure",
  auditEntries().some(
    (entry) => entry.action === "credits.settings.change" && entry.success === false && entry.errorCode,
  ),
  auditEntries().slice(0, 2),
);

// --- /settings ------------------------------------------------------------

result = await post("/settings", { defaultModel: "freebuff:test-model", surprise: "x" });
check("an unknown AI setting key is refused", result.status === 400 && result.code === "unknown_settings_key", result.body);

result = await post("/settings", { limits: { requestsPerDay: 500 } });
check("spending limits need explicit confirmation", result.status === 400 && result.code === "confirmation_required", result.body);

result = await post("/settings", { limits: { requestsPerDay: 500 }, confirm: true, reason: "no" });
check("a too-short reason is refused", result.status === 400 && result.code === "reason_required", result.body);

result = await post("/settings", {
  limits: { requestsPerDay: 500 },
  confirm: true,
  reason: "suite baseline limits",
});
check("a confirmed limits change is accepted", result.status === 200, result.body);

result = await post("/settings", { providers: { freebuff: true }, defaultModel: "freebuff:test-model" });
check("a valid provider save is accepted", result.status === 200, result.body);
const overview = await get("/overview");
check(
  "the saved default model is live",
  overview.body?.defaultModel === "freebuff:test-model",
  overview.body?.defaultModel,
);

// --- mutation protection --------------------------------------------------

process.env.ADMIN_MUTATION_LIMIT = "2";
resetAdminRateLimit();
result = await post("/credits/settings", { actions: { simple_message: { cost: 2 } }, plans: {} });
check("a mutation under the limit is accepted", result.status === 200, result.body);
result = await post("/credits/settings", { actions: { simple_message: { cost: 2 } }, plans: {} });
check("the second mutation under the limit is accepted", result.status === 200, result.body);
result = await post("/credits/settings", { actions: { simple_message: { cost: 2 } }, plans: {} });
check(
  "a burst beyond the limit is refused with 429",
  result.status === 429 && result.code === "too_many_admin_changes",
  result.body,
);
check("the refusal advertises a retry delay", Number(result.headers.get("retry-after")) > 0, result.headers.get("retry-after"));
const readDuringLimit = await get("/overview");
check("reads are never rate limited", readDuringLimit.status === 200, readDuringLimit.status);
delete process.env.ADMIN_MUTATION_LIMIT;
resetAdminRateLimit();

// --- lifecycle ------------------------------------------------------------

const ordinary = adminToken("settings-ordinary", { sub: TEST_ORDINARY_ID });
result = await post("/credits/settings", { actions: {}, plans: {} }, ordinary);
check("an ordinary account cannot change settings", result.status === 403, result.body);

setAdminAuthStubState({ adminExists: false });
const revoked = await get("/overview");
check(
  "a removed administrator loses access with the same still-valid token",
  revoked.status === 403,
  revoked,
);
result = await post("/credits/settings", { actions: { simple_message: { cost: 1 } }, plans: {} });
check("a removed administrator cannot mutate settings", result.status === 403, result.body);
setAdminAuthStubState({ adminExists: true });
const restored = await get("/overview");
check("restoring the admin_users row restores access", restored.status === 200, restored.status);

listener.close();

console.log(`\nPASS ${pass} / ${pass + fail}`);
if (fail > 0) process.exit(1);
