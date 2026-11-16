/**
 * Persistent data directory tests.
 *
 * Proves that DATA_DIR is resolved once and shared, validated before use, and
 * that both a legacy session and a Supabase revocation survive a process
 * restart. Run with: npm run storage:test
 */

import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { DATA_DIR, prepareDataDir, resolveDataDir } from "../server/dataDir";

let pass = 0;
let fail = 0;

const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    pass += 1;
    console.log(`  ok  ${name}`);
  } else {
    fail += 1;
    console.error(`FAIL  ${name}${detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
  }
};

const projectRoot = process.cwd();
const tsx = path.join(projectRoot, "node_modules", ".bin", "tsx");
const probe = path.join(projectRoot, "tests", "helpers", "data-dir-probe.ts");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pbj-data-dir-"));

const runProbe = (mode: string, dataDir: string, extraEnv: Record<string, string> = {}) => {
  const cwd = fs.mkdtempSync(path.join(tempRoot, `cwd-${mode}-`));
  const result = spawnSync(tsx, [probe, mode], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH || "",
      HOME: process.env.HOME || tempRoot,
      NODE_ENV: "test",
      DATA_DIR: dataDir,
      ...extraEnv,
    },
    timeout: 60_000,
  });
  if (result.status !== 0) {
    throw new Error(`probe ${mode} failed: ${result.stderr || result.stdout}`);
  }
  return { parsed: JSON.parse(result.stdout.trim()), cwd };
};

// ---------------------------------------------------------------- resolution
check("default resolves to <cwd>/data", resolveDataDir(undefined) === path.join(process.cwd(), "data"));
check("empty and blank values use the default", resolveDataDir("") === path.join(process.cwd(), "data") && resolveDataDir("   ") === path.join(process.cwd(), "data"));
check("absolute path is kept", resolveDataDir("/var/data") === "/var/data");
check("relative path resolves from cwd", resolveDataDir("var/data") === path.resolve(process.cwd(), "var/data"));
check("relative DATA_DIR default is not resolved twice", path.isAbsolute(DATA_DIR));
check("shared DATA_DIR matches the resolver", DATA_DIR === resolveDataDir(process.env.DATA_DIR));

// ---------------------------------------------------------------- validation
const created = path.join(tempRoot, "nested", "data");
const createdCheck = prepareDataDir(created);
check("missing directory is created", createdCheck.ok && createdCheck.created && fs.statSync(created).isDirectory());
check("created directory is private (0700)", (fs.statSync(created).mode & 0o777) === 0o700, fs.statSync(created).mode.toString(8));

const filePath = path.join(tempRoot, "not-a-dir");
fs.writeFileSync(filePath, "x");
const fileCheck = prepareDataDir(filePath, { probe: false });
check("a file is rejected as DATA_DIR", !fileCheck.ok && /not a directory/.test(String(fileCheck.error)), fileCheck);

const readOnly = path.join(tempRoot, "readonly");
fs.mkdirSync(readOnly, { mode: 0o500 });
const readOnlyCheck = prepareDataDir(readOnly);
check("an unwritable directory is rejected", !readOnlyCheck.ok, readOnlyCheck);
fs.chmodSync(readOnly, 0o700);

// ------------------------------------------------ legacy session after restart
const sessionData = path.join(tempRoot, "session-data");
const first = runProbe("write", sessionData);
check("legacy account file is written inside DATA_DIR", fs.existsSync(path.join(sessionData, "auth.json")));
check("no data file is written to the working directory", !fs.existsSync(path.join(first.cwd, "data")));
check("legacy account file is private (0600)", (fs.statSync(path.join(sessionData, "auth.json")).mode & 0o777) === 0o600);

const second = runProbe("read", sessionData, { PROBE_TOKEN: first.parsed.token });
check("legacy session survives a process restart", second.parsed.userId === first.parsed.userId, second.parsed);

// --------------------------------------------- revocation survives a restart
const revocationData = path.join(tempRoot, "revocation-data");
const revoked = runProbe("revoke", revocationData);
const revocationFile = path.join(revocationData, "supabase-sessions.json");
check("revocation file is written inside DATA_DIR", revoked.parsed.file === true && fs.existsSync(revocationFile));
check("revocation file is private (0600)", (fs.statSync(revocationFile).mode & 0o777) === 0o600);
check("revocation file stores no cookie or token", !fs.readFileSync(revocationFile, "utf8").includes(revoked.parsed.cookie));

const checked = runProbe("check", revocationData, { PROBE_COOKIE: revoked.parsed.cookie });
check("revoked session is rejected after a process restart", checked.parsed.revoked === true, checked.parsed);

console.log(`\n${pass} passed, ${fail} failed`);
fs.rmSync(tempRoot, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
