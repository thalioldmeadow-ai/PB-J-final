import fs from "fs";
import os from "os";
import path from "path";
import { loadLocalEnv } from "./env";

// When this module is first reached through the server entrypoint, its imports
// are evaluated before the server body. Load the local environment here so a
// DATA_DIR set in .env is honoured; tests and operator scripts never trigger it.
const launchedAsServer = /^(server\.ts|server\.cjs)$/.test(path.basename(process.argv[1] || ""));
if (launchedAsServer) loadLocalEnv();

/**
 * One resolved data directory for every persistent application file.
 *
 * Production mounts a persistent disk and sets DATA_DIR to it (Render:
 * `/var/data`). Development and tests fall back to `<cwd>/data`, which matches
 * the historical layout, so existing local files keep working untouched.
 */
const expandHome = (value: string): string => {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
};

export const resolveDataDir = (raw: string | undefined = process.env.DATA_DIR): string => {
  const value = (raw ?? "").trim();
  if (!value) return path.join(process.cwd(), "data");
  const expanded = expandHome(value);
  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(process.cwd(), expanded);
};

/** Resolved once per process: every module must share this value. */
export const DATA_DIR = resolveDataDir();

/** A path inside the shared data directory. Never build `data/` paths elsewhere. */
export const dataFile = (...segments: string[]): string => path.join(DATA_DIR, ...segments);

export interface DataDirCheck {
  ok: boolean;
  dir: string;
  created: boolean;
  error?: string;
}

/**
 * Create the directory when missing, then prove it is a writable directory.
 * The optional probe catches read-only mounts where an access check alone can
 * succeed. It never fall back to a temporary directory: callers decide whether
 * an unavailable directory is fatal.
 */
export const prepareDataDir = (
  dir: string = DATA_DIR,
  options: { probe?: boolean } = {},
): DataDirCheck => {
  let created = false;
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      created = true;
    }
    const stat = fs.statSync(dir);
    if (!stat.isDirectory()) {
      return { ok: false, dir, created, error: "path exists but is not a directory" };
    }
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    if (options.probe !== false) {
      const probe = path.join(dir, `.write-probe-${process.pid}`);
      fs.writeFileSync(probe, "", { mode: 0o600 });
      fs.unlinkSync(probe);
    }
    return { ok: true, dir, created };
  } catch (error) {
    return {
      ok: false,
      dir,
      created,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

/** Throwing variant for write paths that already handle failure explicitly. */
export const ensureDataDir = (dir: string = DATA_DIR): void => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
};
