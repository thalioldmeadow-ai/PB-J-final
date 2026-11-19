/**
 * Stage 8.6-safe public-schema audit.
 *
 * `schema:catalog` reads `.env`, which holds production values, so it cannot be
 * run unchanged during a disposable-project test. This wrapper loads the
 * validated Stage 8.6 target first (which already refuses production), requires
 * the exact per-command confirmation, and then runs the same read-only audit.
 *
 *   STAGE86_CONFIRM_TARGET="https://<test-ref>.supabase.co" npm run stage86:schema
 */

const { loadStage86Target, requireTargetConfirmation } = await import("./target");

const target = loadStage86Target();
if (target.projectRef !== "bzexlprowonjnlofbetm") {
  throw new Error(`Refusing to run: unexpected Stage 8.6 target ${target.projectRef}`);
}
requireTargetConfirmation(target);

const productionRef = "hiigecnrtnvhtfkkoqln";
if (
  (process.env.SUPABASE_URL || "").includes(productionRef) ||
  (process.env.SUPABASE_DB_URL || "").includes(productionRef)
) {
  throw new Error("Refusing to run: production connection values are present.");
}

await import("../verify-schema-catalog");
