/**
 * Permanent administrator provisioning.
 *
 * Promotes an EXISTING, already-confirmed Supabase account to administrator by
 * inserting its user id into public.admin_users with the service role. It never
 * creates an account, never sets or prints a password, and never uses the
 * browser. The person signs in normally; this script only grants the role.
 *
 * Dry-run by default. Nothing is written without --apply or --revoke.
 *
 *   npx tsx scripts/provision-administrator.ts                       # plan only
 *   npx tsx scripts/provision-administrator.ts --apply --email you@example.com
 *   npx tsx scripts/provision-administrator.ts --revoke --email you@example.com
 *
 * Guards:
 *   - the account must already exist and be email-confirmed;
 *   - a profile must already exist (the signup trigger creates it);
 *   - @example.com / @example.test addresses are refused unless
 *     --allow-test-address is passed, so a fixture cannot become the permanent
 *     administrator by accident;
 *   - --revoke removes the admin_users row only, never the account.
 */

import path from "node:path";

try {
  if (typeof process.loadEnvFile === "function") {
    process.loadEnvFile(path.resolve(process.cwd(), ".env"));
  }
} catch {
  // injected env is fine
}

const { getSupabaseAdminClient } = await import("../server/supabaseClient");
const { isSupabaseAdmin } = await import("../server/security/adminAuth");

const APPLY = process.argv.includes("--apply");
const REVOKE = process.argv.includes("--revoke");
const ALLOW_TEST = process.argv.includes("--allow-test-address");
const emailFlag = process.argv.indexOf("--email");
const EMAIL = (emailFlag > -1 ? String(process.argv[emailFlag + 1] || "") : "").trim().toLowerCase();

const admin = getSupabaseAdminClient();

const fail = (message: string, code = 1) => {
  console.error(`FAIL: ${message}`);
  process.exit(code);
};

const listAllUsers = async () => {
  const users: Array<{ id: string; email: string; confirmed: boolean }> = [];
  for (let page = 1; page <= 50; page += 1) {
    const listed = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (listed.error) fail(`could not list auth users: ${listed.error.message}`);
    const batch = listed.data?.users || [];
    for (const user of batch) {
      users.push({
        id: String(user.id),
        email: String(user.email || "").toLowerCase(),
        confirmed: Boolean(user.email_confirmed_at || user.confirmed_at),
      });
    }
    if (batch.length < 200) break;
  }
  return users;
};

console.log("Permanent administrator provisioning");
console.log("====================================");
console.log(`Mode: ${REVOKE ? "revoke" : APPLY ? "apply" : "plan only (no changes)"}`);

if (!APPLY && !REVOKE) {
  const users = await listAllUsers();
  const admins = await admin.from("admin_users").select("user_id");
  const adminIds = new Set((admins.data || []).map((row: any) => String(row.user_id)));
  console.log(`Administrators at rest: ${adminIds.size}`);
  console.log("");
  console.log("Confirmed accounts eligible for promotion:");
  for (const user of users.filter((entry) => entry.confirmed && !adminIds.has(entry.id))) {
    console.log(`  ${user.id.slice(0, 8)}…  ${user.email}`);
  }
  console.log("");
  console.log("Plan (nothing written):");
  console.log("  1. confirm the account exists, is email-confirmed and has a profile;");
  console.log("  2. insert exactly that user id into public.admin_users with the service role;");
  console.log("  3. verify isSupabaseAdmin() is true and ordinary users stay denied;");
  console.log("  4. run the endpoint verification with TEST_ADMIN_EMAIL set.");
  console.log("");
  console.log("Re-run with --apply --email <address> after approval. No password is created or printed.");
  process.exit(0);
}

if (!EMAIL) fail("--email is required for --apply and --revoke");
if (!ALLOW_TEST && /@example\.(com|test)$/i.test(EMAIL)) {
  fail(`${EMAIL} is a test address; pass --allow-test-address only for a deliberate fixture administrator`);
}

const users = await listAllUsers();
const user = users.find((entry) => entry.email === EMAIL);
if (!user) fail(`no Supabase account matches ${EMAIL}; the person must sign up first`);
if (!user.confirmed) fail(`${EMAIL} is not email-confirmed yet`);

const profile = await admin.from("profiles").select("id,display_name").eq("id", user.id).maybeSingle();

if (REVOKE) {
  const removed = await admin.from("admin_users").delete().eq("user_id", user.id);
  if (removed.error) fail(`could not remove the administrator row: ${removed.error.message}`);
  const stillAdmin = await isSupabaseAdmin(user.id);
  const remaining = await admin.from("admin_users").select("user_id").eq("user_id", user.id);
  console.log(`Revoked administrator: ${EMAIL} (${user.id})`);
  console.log(`  isSupabaseAdmin(): ${stillAdmin}`);
  console.log(`  admin_users rows for the account: ${remaining.data?.length ?? "?"}`);
  console.log("The account and its data were not deleted.");
  process.exit(stillAdmin ? 1 : 0);
}

if (!profile.data) fail(`auth user ${user.id} has no profile row; sign in once to finish provisioning`);

const inserted = await admin
  .from("admin_users")
  .insert({ user_id: user.id })
  .select("user_id")
  .maybeSingle();

// A duplicate is success: the account is already an administrator.
if (inserted.error && !/duplicate key|already exists/i.test(inserted.error.message)) {
  fail(`could not insert the administrator row: ${inserted.error.message}`);
}

const [isAdmin, row] = await Promise.all([
  isSupabaseAdmin(user.id),
  admin.from("admin_users").select("user_id").eq("user_id", user.id),
]);

console.log(`Administrator: ${EMAIL} (${user.id})`);
console.log(`  profile: present`);
console.log(`  admin_users rows: ${row.data?.length ?? "?"}`);
console.log(`  isSupabaseAdmin(): ${isAdmin}`);
console.log("");
console.log("Next: TEST_ADMIN_EMAIL=<address> npx tsx scripts/verify-admin-endpoints.ts");
process.exit(isAdmin && (row.data?.length || 0) > 0 ? 0 : 1);
