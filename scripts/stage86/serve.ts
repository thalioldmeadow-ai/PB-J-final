/**
 * Start the app against the Stage 8.6 disposable target.
 *
 * The target must be validated and explicitly confirmed before the child
 * process starts. This still does not apply migrations; it only serves the app.
 */

import { spawn } from "node:child_process";
import { loadStage86Target, requireTargetConfirmation } from "./target";

try {
  const target = loadStage86Target();
  requireTargetConfirmation(target);
  console.log("Starting the app with the validated Stage 8.6 environment.");
  console.log("No migration is applied by this command.");

  const child = spawn("npm", ["run", "dev"], {
    cwd: process.cwd(),
    env: { ...process.env, STAGE86_TEST_PROJECT: "true" },
    stdio: "inherit",
  });

  const stop = (signal: NodeJS.Signals) => {
    if (!child.killed) child.kill(signal);
  };
  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));
  child.once("exit", (code) => {
    process.exitCode = code ?? 1;
  });
  child.once("error", (error) => {
    console.error(`Could not start the development server: ${error.message}`);
    process.exitCode = 1;
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : "Stage 8.6 target validation failed.");
  process.exitCode = 1;
}
