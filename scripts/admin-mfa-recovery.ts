/**
 * Administrator MFA recovery.
 *
 * Removes the TOTP factors from one administrator account so the operator can
 * sign in with their password and enroll a new authenticator. This is the only
 * supported recovery path: there is no shared recovery password, no universal
 * bypass and no replacement for the retired AI_ADMIN_TOKEN.
 *
 * Requires the server-side service-role credential, so it can only be run by
 * someone who already controls the deployment — the same trust level needed to
 * add or remove an administrator in admin_users.
 *
 *   npm run admin:mfa:recovery -- --email admin@example.com --list
 *   npm run admin:mfa:recovery -- --email admin@example.com --confirm=remove-mfa
 *
 * Only the account's email, user id and factor ids are printed. No token,
 * secret or session value is read or shown.
 */
import path from "path";

import { getSupabaseAdminClient } from "../server/supabaseClient";

if (typeof process.loadEnvFile === "function") {
  try {
    process.loadEnvFile(path.resolve(process.cwd(), ".env"));
  } catch {
    // Hosted runs inject the variables instead of shipping a file.
  }
}

const args = process.argv.slice(2);
const flag = (name: string): string | null => {
  const prefix = `--${name}=`;
  const inline = args.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = args.indexOf(`--${name}`);
  if (index >= 0 && args[index + 1] && !args[index + 1].startsWith("--")) return args[index + 1];
  return null;
};

const email = (flag("email") || process.env.TEST_ADMIN_EMAIL || "").trim().toLowerCase();
const confirm = flag("confirm");
const listOnly = args.includes("--list");

const url = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

if (!email) {
  console.error("BLOCKED: pass --email <administrator address>.");
  process.exit(2);
}
if (!url || !serviceKey) {
  console.error("BLOCKED: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set on the server.");
  process.exit(2);
}

const headers = {
  apikey: serviceKey,
  Authorization: `Bearer ${serviceKey}`,
  "Content-Type": "application/json",
};

interface SupabaseUser {
  id: string;
  email?: string | null;
  factors?: Array<{ id: string; factor_type?: string; status?: string; friendly_name?: string | null }>;
}

const admin = getSupabaseAdminClient();

// Locate the account by email without printing anything from the auth record.
let found: SupabaseUser | null = null;
for (let page = 1; page <= 20 && !found; page += 1) {
  const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
  if (error) {
    console.error(`BLOCKED: the user list could not be read (${error.message}).`);
    process.exit(3);
  }
  found = (data?.users ?? []).find((user) => (user.email || "").toLowerCase() === email) as
    | SupabaseUser
    | undefined ?? null;
  if ((data?.users ?? []).length < 200) break;
}

if (!found) {
  console.error(`BLOCKED: no auth user matches ${email}.`);
  process.exit(3);
}
const userId = found.id;

// Refuse to touch an account that is not an administrator: recovery must never
// become a way to grant administrator access.
const adminRows = await fetch(
  `${url}/rest/v1/admin_users?select=user_id&user_id=eq.${encodeURIComponent(userId)}&limit=1`,
  { headers },
);
if (!adminRows.ok) {
  console.error(`BLOCKED: administrator membership could not be checked (HTTP ${adminRows.status}).`);
  process.exit(3);
}
const membership = (await adminRows.json()) as unknown;
if (!Array.isArray(membership) || membership.length === 0) {
  console.error(`BLOCKED: ${email} is not listed in admin_users.`);
  process.exit(3);
}

// listUsers() omits factors, so read the single account, which includes them.
const detailResponse = await fetch(`${url}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
  headers,
});
if (!detailResponse.ok) {
  console.error(`BLOCKED: the MFA factors could not be read (HTTP ${detailResponse.status}).`);
  process.exit(3);
}
const detail = (await detailResponse.json()) as SupabaseUser;
const factors = (detail.factors ?? []).filter((factor) => (factor.factor_type || "totp") === "totp");
console.log(`administrator: ${email} (${userId})`);
if (factors.length === 0) {
  console.log("factors: none enrolled — sign in with the password and enroll an authenticator.");
  process.exit(0);
}
for (const factor of factors) {
  console.log(`factor: ${factor.id} type=${factor.factor_type ?? "totp"} status=${factor.status ?? "unknown"}`);
}

if (listOnly) {
  console.log("listed only; re-run with --confirm=remove-mfa to remove these factors.");
  process.exit(0);
}
if (confirm !== "remove-mfa") {
  console.error("BLOCKED: re-run with --confirm=remove-mfa to remove the factors above.");
  process.exit(2);
}

let removed = 0;
for (const factor of factors) {
  const response = await fetch(
    `${url}/auth/v1/admin/users/${encodeURIComponent(userId)}/factors/${encodeURIComponent(factor.id)}`,
    { method: "DELETE", headers },
  );
  if (!response.ok && response.status !== 404) {
    console.error(`FAILED: factor ${factor.id} could not be removed (HTTP ${response.status}).`);
    process.exit(3);
  }
  removed += 1;
}

console.log(`removed ${removed} factor(s). ${email} can now sign in with the password and enroll again.`);
