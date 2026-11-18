import path from "path";

/**
 * Production is either explicit (`NODE_ENV=production`) or implied by running
 * the bundled server (`dist/server.cjs`). One definition is shared by the data
 * directory resolver and the startup checks so they cannot disagree.
 */
export const isProductionRuntime = (): boolean => {
  if (process.env.NODE_ENV === "production") return true;
  const entry = process.argv[1] || "";
  return /(^|[\\/])dist[\\/]server\.cjs$/.test(entry) || entry.endsWith("server.cjs");
};

let envFileLoaded = false;

/**
 * Load `.env` only for a local development server. A production process reads
 * the host's environment exclusively, unless an operator explicitly opts in to
 * a local smoke test with ALLOW_LOCAL_ENV_FILE=true.
 */
export const loadLocalEnv = (): void => {
  if (envFileLoaded) return;
  envFileLoaded = true;
  // The Stage 8.6 launcher has already parsed and validated its explicit
  // `.env.stage86-test` file. Never let a normal `.env` overwrite that target.
  if (process.env.STAGE86_TEST_PROJECT === "true") return;
  const allowed = process.env.ALLOW_LOCAL_ENV_FILE === "true" || !isProductionRuntime();
  if (!allowed || typeof process.loadEnvFile !== "function") return;
  try {
    process.loadEnvFile(path.resolve(process.cwd(), ".env"));
  } catch {
    // No .env present, which is expected when the host injects variables.
  }
};
