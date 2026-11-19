/**
 * Stage 8.6-safe RLS catalog audit.
 *
 * `security:rls-catalog` reads `.env`, which holds production values, so running
 * it during a disposable-project test silently audits production instead. This
 * wrapper loads the Stage 8.6 target first (which already refuses production),
 * then runs the same read-only audit against the disposable project only.
 *
 *   npm run stage86:rls
 */

const { loadStage86Target } = await import("./target");

const target = loadStage86Target();
if (target.projectRef !== "bzexlprowonjnlofbetm") {
  throw new Error(`Refusing to run: unexpected Stage 8.6 target ${target.projectRef}`);
}
const productionRef = "hiigecnrtnvhtfkkoqln";
if ((process.env.SUPABASE_URL || "").includes(productionRef) || (process.env.SUPABASE_DB_URL || "").includes(productionRef)) {
  throw new Error("Refusing to run: production connection values are present.");
}

console.log(`Stage 8.6 RLS audit target: ${target.projectRef} (read-only)\n`);
await import("../verify-rls-catalog");
