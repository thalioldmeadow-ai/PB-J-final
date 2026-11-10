/**
 * Dedicated test-administrator provisioning.
 *
 * Dry-run by default: it prints the plan and exits without writing anything.
 * Nothing is created or removed unless --apply or --remove is passed, which is
 * why this needs explicit operator approval.
 *
 * It creates ONE new Supabase Auth user and ONE public.admin_users row for that
 * user. It never promotes an existing account, never uses the frontend, and
 * never prints a password or token.
 *
 *   npx tsx scripts/provision-test-admin.ts            # plan only
 *   npx tsx scripts/provision-test-admin.ts --apply    # create admin
 *   npx tsx scripts/provision-test-admin.ts --remove --email <email>
 */

import path from "node:path";
import { randomUUID } from "node:crypto";

try {
  if (typeof process.loadEnvFile === "function") {
    process.loadEnvFile(path.resolve(process.cwd(), ".env"));
  }
} catch {
  // A host may inject variables directly.
}

const { getSupabaseAdminClient } = await import("../server/supabaseClient");
const { isSupabaseAdmin } = await import("../server/security/adminAuth");

const APPLY = process.argv.includes("--apply");
const REMOVE = process.argv.includes("--remove");
const emailFlag = process.argv.indexOf("--email");
const emailFromFlag = emailFlag > -1 ? String(process.argv[emailFlag + 1] || "").trim().toLowerCase() : "";
const EMAIL =
  emailFromFlag ||
  (process.env.TEST_ADMIN_EMAIL || "").trim().toLowerCase() ||
  `pbj.admin.${Date.now().toString(36)}@example.com`;

const admin = getSupabaseAdminClient();

console.log("Dedicated test administrator");
console.log("============================");
console.log(`Target email: ${EMAIL}`);
console.log(`Mode: ${REMOVE ? "remove" : APPLY ? "apply" : "plan only (no changes)"}`);
console.log("");

if (REMOVE) {
  const listed = await admin.auth.admin.listUsers({ page: 1, perPage: 200 });
  if (listed.error) {
    console.error(`FAIL: could not list users: ${listed.error.message}`);
    process.exit(1);
  }
  const user = listed.data?.users.find((entry: any) => String(entry.email || "").toLowerCase() === EMAIL);
  if (!user) {
    console.log(`No account matches ${EMAIL}; nothing to remove.`);
    process.exit(0);
  }
  const deleted = await admin.auth.admin.deleteUser(user.id);
  if (deleted.error) {
    console.error(`FAIL: could not delete ${user.id}: ${deleted.error.message}`);
    process.exit(1);
  }
  const remaining = await admin.from("admin_users").select("user_id").eq("user_id", user.id);
  console.log(`Removed ${EMAIL} (${user.id}); admin_users rows remaining=${remaining.data?.length ?? "?"}`);
  console.log("The admin_users row is removed by the auth.users cascade.");
  process.exit(0);
}

if (!APPLY) {
  console.log("Plan (nothing written):");
  console.log("  1. create a confirmed Supabase Auth user with the target email;");
  console.log("  2. insert exactly that user id into public.admin_users with the service role;");
  console.log("  3. verify isSupabaseAdmin() returns true and the profile exists;");
  console.log("  4. re-run the two-account suite to confirm ordinary users stay blocked.");
  console.log("");
  console.log("Re-run with --apply once an operator has approved creating this administrator.");
  process.exit(0);
}

const created = await admin.auth.admin.createUser({
  email: EMAIL,
  email_confirm: true,
  password: `Pbj-Admin-${randomUUID()}!9`,
  user_metadata: { display_name: "PBJ Test Admin" },
});

if (created.error || !created.data?.user?.id) {
  console.error(`FAIL: could not create the auth user: ${created.error?.message || "no user returned"}`);
  process.exit(1);
}

const userId = created.data.user.id;
const inserted = await admin
  .from("admin_users")
  .insert({ user_id: userId })
  .select("user_id")
  .maybeSingle();

if (inserted.error) {
  console.error(`FAIL: auth user ${userId} was created but admin_users insert failed: ${inserted.error.message}`);
  console.error("Remove it with: npx tsx scripts/provision-test-admin.ts --remove --email " + EMAIL);
  process.exit(1);
}

const [isAdmin, profile] = await Promise.all([
  isSupabaseAdmin(userId),
  admin.from("profiles").select("id,display_name").eq("id", userId).maybeSingle(),
]);

console.log(`Created administrator: ${EMAIL}`);
console.log(`  auth.users id: ${userId}`);
console.log(`  profiles row: ${profile.data ? "present" : "missing"} (created by the auth trigger)`);
console.log(`  admin_users row: present`);
console.log(`  isSupabaseAdmin(): ${isAdmin}`);
console.log("");
console.log("Session for testing: mint a magic link for this email (no password is printed or stored).");
console.log(`Remove later with: npx tsx scripts/provision-test-admin.ts --remove --email ${EMAIL}`);
process.exit(isAdmin ? 0 : 1);
