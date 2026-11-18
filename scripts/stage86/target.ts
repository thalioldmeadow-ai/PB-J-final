/**
 * Stage 8.6 disposable-target guard.
 *
 * This module deliberately does not read `.env` and does not import the app's
 * environment loader. It parses one explicitly selected `.env.stage86-*` file,
 * clears inherited Supabase values, and refuses anything that looks like the
 * known production project or a non-loopback app origin.
 *
 * Secrets are never printed. Only the project URL/ref and variable presence are
 * reported.
 */

import fs from "node:fs";
import path from "node:path";

export const STAGE86_ENV_NAME = ".env.stage86-test";
export const STAGE86_DATA_DIR = ".stage86/data";
export const STAGE86_PORT = 3200;
export const STAGE86_CONFIRMATION_VARIABLE = "STAGE86_CONFIRM_TARGET";

// This is the project ref recorded in docs/security-verification.md. It is
// public metadata, not a credential. Keep it forbidden even if someone points
// this script at a copied `.env`.
const KNOWN_PRODUCTION_REFS = new Set(["hiigecnrtnvhtfkkoqln"]);

const APP_ENV_KEYS = [
  "NODE_ENV",
  "PORT",
  "DATA_DIR",
  "APP_ORIGIN",
  "SUPABASE_AUTH_ENABLED",
  "SUPABASE_URL",
  "SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_JWKS_URL",
  "SUPABASE_JWT_ISSUER",
  "SUPABASE_JWT_AUDIENCE",
  "VITE_SUPABASE_URL",
  "VITE_SUPABASE_ANON_KEY",
  "STAGE86_TEST_PROJECT",
  "STAGE86_TEST_PROJECT_REF",
  "STAGE86_TEST_PROJECT_URL",
  "STAGE86_PRODUCTION_PROJECT_REF",
  STAGE86_CONFIRMATION_VARIABLE,
  "SUPABASE_DB_URL",
  "SUPABASE_DB_PASSWORD",
  "SUPABASE_ACCESS_TOKEN",
] as const;

const REQUIRED_SERVER_KEYS = [
  "SUPABASE_URL",
  "SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
] as const;

export interface Stage86Target {
  envFile: string;
  url: string;
  projectRef: string;
  appOrigin: string;
  dataDir: string;
  port: number;
  serverVariables: Record<(typeof REQUIRED_SERVER_KEYS)[number], boolean>;
  dbUrlPresent: boolean;
  dbPasswordPresent: boolean;
}

const fail = (message: string): never => {
  throw new Error(`Stage 8.6 target refused: ${message}`);
};

const normaliseUrl = (value: string): string => value.trim().replace(/\/+$/, "");

const isPlaceholder = (value: string): boolean =>
  !value || /YOUR_|CHANGE_ME|<[^>]+>|EXAMPLE/i.test(value);

const parseEnv = (text: string): Record<string, string> => {
  const values: Record<string, string> = {};
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
    if (!match) fail(`line ${index + 1} is not a KEY=VALUE assignment`);
    const key = match[1];
    let value = match[2].trim();
    if (value.startsWith('"') || value.startsWith("'")) {
      const quote = value[0];
      if (!value.endsWith(quote) || value.length < 2) {
        fail(`line ${index + 1} has an unterminated quoted value`);
      }
      value = value.slice(1, -1);
    } else {
      const comment = value.indexOf(" #");
      if (comment >= 0) value = value.slice(0, comment).trim();
    }
    if (!(APP_ENV_KEYS as readonly string[]).includes(key)) {
      fail(`unsupported environment key ${key}; only documented Stage 8.6 keys are applied`);
    }
    values[key] = value;
  }
  return values;
};

const resolveEnvFile = (): string => {
  const root = process.cwd();
  const requested = (process.env.STAGE86_ENV_FILE || STAGE86_ENV_NAME).trim();
  const resolved = path.resolve(root, requested);
  const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  if (!resolved.startsWith(rootPrefix)) fail("the env file must be inside the project root");
  const base = path.basename(resolved);
  if (!base.startsWith(".env.stage86")) fail("the env file must be named .env.stage86-test");
  if (!fs.existsSync(resolved)) {
    fail(`${base} is missing; copy .env.stage86-test.example and fill it from the disposable project`);
  }
  return resolved;
};

/**
 * Load the explicitly selected test config. Every inherited Supabase/app value
 * is removed first, so a production shell export or a stale `.env` cannot be
 * used as a silent fallback.
 */
export const loadStage86Target = (): Stage86Target => {
  const envFile = resolveEnvFile();
  let parsed: Record<string, string>;
  try {
    parsed = parseEnv(fs.readFileSync(envFile, "utf8"));
  } catch (error) {
    fail(error instanceof Error ? error.message : "the env file could not be read");
  }

  // Confirmation is deliberately a caller-supplied, per-command value. Do not
  // let a saved env file satisfy its own confirmation.
  for (const key of APP_ENV_KEYS) {
    if (key !== STAGE86_CONFIRMATION_VARIABLE) delete process.env[key];
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (key === STAGE86_CONFIRMATION_VARIABLE) continue;
    process.env[key] = value;
  }
  // Do not let an inherited file selector or local-env opt-in affect the
  // server; the values above are the complete test environment.
  delete process.env.ALLOW_LOCAL_ENV_FILE;

  if (process.env.STAGE86_TEST_PROJECT !== "true") {
    fail('STAGE86_TEST_PROJECT must be exactly "true"');
  }

  const rawUrl = (process.env.SUPABASE_URL || "").trim();
  if (isPlaceholder(rawUrl)) fail("SUPABASE_URL is still a placeholder");
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    fail("SUPABASE_URL is not a valid URL");
  }
  if (url.protocol !== "https:") fail("SUPABASE_URL must use https");
  const hostMatch = /^([a-z0-9]{20})\.supabase\.co$/i.exec(url.hostname);
  if (!hostMatch) fail("SUPABASE_URL must be https://<20-character-ref>.supabase.co");
  const projectRef = hostMatch[1].toLowerCase();

  const expectedRef = (process.env.STAGE86_TEST_PROJECT_REF || "").trim().toLowerCase();
  if (!expectedRef || expectedRef !== projectRef) {
    fail("STAGE86_TEST_PROJECT_REF does not match the project ref in SUPABASE_URL");
  }
  const markerUrl = normaliseUrl(process.env.STAGE86_TEST_PROJECT_URL || "");
  if (markerUrl !== normaliseUrl(rawUrl)) {
    fail("STAGE86_TEST_PROJECT_URL does not match SUPABASE_URL");
  }

  const productionRef = (process.env.STAGE86_PRODUCTION_PROJECT_REF || "").trim().toLowerCase();
  if (productionRef && productionRef === projectRef) {
    fail("the target matches STAGE86_PRODUCTION_PROJECT_REF");
  }
  if (KNOWN_PRODUCTION_REFS.has(projectRef)) {
    fail("the target is the known production project ref");
  }

  if ((process.env.SUPABASE_AUTH_ENABLED || "").toLowerCase() !== "true") {
    fail("SUPABASE_AUTH_ENABLED must be true for the sync test");
  }

  const appOriginRaw = (process.env.APP_ORIGIN || "").trim();
  let appOrigin: URL;
  try {
    appOrigin = new URL(appOriginRaw);
  } catch {
    fail("APP_ORIGIN is not a valid URL");
  }
  if (
    !["http:", "https:"].includes(appOrigin.protocol) ||
    !["127.0.0.1", "localhost", "[::1]"].includes(appOrigin.hostname) ||
    appOrigin.pathname !== "/" ||
    appOrigin.search ||
    appOrigin.hash
  ) {
    fail("APP_ORIGIN must be a loopback origin such as http://127.0.0.1:3200");
  }

  const dataDir = path.resolve(process.cwd(), (process.env.DATA_DIR || "").trim());
  const allowedDataRoot = path.resolve(process.cwd(), ".stage86");
  const dataPrefix = allowedDataRoot.endsWith(path.sep) ? allowedDataRoot : `${allowedDataRoot}${path.sep}`;
  if (dataDir !== path.join(allowedDataRoot, "data") && !dataDir.startsWith(dataPrefix)) {
    fail("DATA_DIR must stay inside .stage86/; do not point a test at the real data directory");
  }
  if ((process.env.NODE_ENV || "").toLowerCase() === "production") {
    fail("NODE_ENV=production is never allowed for this test target");
  }
  const port = Number(process.env.PORT || STAGE86_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 3000) {
    fail("PORT must be an explicit non-3000 local test port (3200 is the documented default)");
  }
  const originPort = Number(
    appOrigin.port || (appOrigin.protocol === "https:" ? 443 : 80),
  );
  if (originPort !== port) {
    fail("APP_ORIGIN port must match PORT so cookies and callbacks target this test server only");
  }

  for (const key of REQUIRED_SERVER_KEYS) {
    const value = (process.env[key] || "").trim();
    if (isPlaceholder(value)) fail(`${key} is missing or still a placeholder`);
  }
  const anon = process.env.SUPABASE_ANON_KEY || "";
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  if (anon === service) fail("the anon and service-role keys must be different");

  const dbUrl = (process.env.SUPABASE_DB_URL || "").trim();
  if (dbUrl && isPlaceholder(dbUrl)) fail("SUPABASE_DB_URL is still a placeholder");
  if (dbUrl) {
    let db: URL;
    try {
      db = new URL(dbUrl);
    } catch {
      fail("SUPABASE_DB_URL is not a valid URL");
    }
    if (!["postgres:", "postgresql:"].includes(db.protocol)) fail("SUPABASE_DB_URL must be PostgreSQL");
    const dbHost = db.hostname.toLowerCase();
    const isDirect = dbHost === `db.${projectRef}.supabase.co`;
    const isPooler = dbHost.endsWith(".pooler.supabase.com") && db.username.includes(projectRef);
    if (!isDirect && !isPooler) {
      fail("SUPABASE_DB_URL host does not belong to the selected test project");
    }
  }

  return {
    envFile,
    url: normaliseUrl(rawUrl),
    projectRef,
    appOrigin: normaliseUrl(appOriginRaw),
    dataDir,
    port,
    serverVariables: {
      SUPABASE_URL: Boolean(process.env.SUPABASE_URL),
      SUPABASE_ANON_KEY: Boolean(process.env.SUPABASE_ANON_KEY),
      SUPABASE_SERVICE_ROLE_KEY: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY),
    },
    dbUrlPresent: Boolean(dbUrl),
    dbPasswordPresent: Boolean((process.env.SUPABASE_DB_PASSWORD || "").trim()),
  };
};

export const describeTarget = (target: Stage86Target): string => [
  "Stage 8.6 disposable test target",
  `  env file: ${path.relative(process.cwd(), target.envFile)}`,
  `  project:  ${target.url}`,
  `  ref:      ${target.projectRef}`,
  `  app:      ${target.appOrigin}`,
  `  data:     ${path.relative(process.cwd(), target.dataDir)}`,
  `  port:     ${target.port}`,
  `  server variables: ${Object.entries(target.serverVariables)
    .map(([name, present]) => `${name}=${present ? "present" : "missing"}`)
    .join(" ")}`,
  `  database URL: ${target.dbUrlPresent ? "present" : "not set"}`,
  `  database password: ${target.dbPasswordPresent ? "present" : "not set"}`,
].join("\n");

/**
 * Must be called by every command that can mutate or read the hosted test
 * database. The exact URL must be repeated; a typo or a copied production URL
 * cannot pass.
 */
export const requireTargetConfirmation = (target: Stage86Target): void => {
  const supplied = normaliseUrl(process.env[STAGE86_CONFIRMATION_VARIABLE] || "");
  console.log(describeTarget(target));
  if (supplied !== target.url) {
    fail(
      `confirmation required. Set ${STAGE86_CONFIRMATION_VARIABLE} to the exact target URL shown above.`,
    );
  }
  console.log("Target confirmed for this command only.");
};
