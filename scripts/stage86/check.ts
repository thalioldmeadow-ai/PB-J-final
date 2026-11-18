/**
 * Offline validation for the Stage 8.6 disposable target.
 *
 * It never contacts Supabase. `--confirm` additionally checks the exact URL
 * confirmation variable; `--db` requires the migration-only database URL.
 */

import {
  describeTarget,
  loadStage86Target,
  requireTargetConfirmation,
} from "./target";

const args = new Set(process.argv.slice(2));

try {
  const target = loadStage86Target();
  console.log(describeTarget(target));
  if (args.has("--db") && !target.dbUrlPresent) {
    throw new Error("SUPABASE_DB_URL is required for a migration command.");
  }
  if (args.has("--confirm")) requireTargetConfirmation(target);
  console.log("PASS: Stage 8.6 target configuration is isolated and complete.");
  console.log("No network request was made and no migration was applied.");
} catch (error) {
  console.error(error instanceof Error ? error.message : "Stage 8.6 target validation failed.");
  process.exitCode = 1;
}
