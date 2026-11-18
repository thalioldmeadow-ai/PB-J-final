/**
 * Guard tests for the Stage 8.6 disposable target.
 *
 * Every fixture uses synthetic values. No network call is made and no real
 * credential or `.env` file is read.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  loadStage86Target,
  requireTargetConfirmation,
  STAGE86_CONFIRMATION_VARIABLE,
} from "../scripts/stage86/target";

let passed = 0;
let failed = 0;
const check = (name: string, fn: () => void) => {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL  ${name} :: ${error instanceof Error ? error.message : String(error)}`);
  }
};

const testRef = "abcdefghijklmnopqrst";
const testUrl = `https://${testRef}.supabase.co`;
const synthetic = [
  'STAGE86_TEST_PROJECT="true"',
  `STAGE86_TEST_PROJECT_REF="${testRef}"`,
  `STAGE86_TEST_PROJECT_URL="${testUrl}"`,
  'STAGE86_PRODUCTION_PROJECT_REF="hiigecnrtnvhtfkkoqln"',
  'NODE_ENV="test"',
  'PORT="3200"',
  'DATA_DIR=".stage86/data"',
  'APP_ORIGIN="http://127.0.0.1:3200"',
  'SUPABASE_AUTH_ENABLED="true"',
  `SUPABASE_URL="${testUrl}"`,
  'SUPABASE_ANON_KEY="synthetic-anon-key"',
  'SUPABASE_SERVICE_ROLE_KEY="synthetic-service-role-key"',
  `VITE_SUPABASE_URL="${testUrl}"`,
  'VITE_SUPABASE_ANON_KEY="synthetic-anon-key"',
  'SUPABASE_DB_URL=""',
  'SUPABASE_DB_PASSWORD=""',
].join("\n");

const files: string[] = [];
const writeFixture = (name: string, content: string): string => {
  const file = `.env.stage86-test-${name}-${process.pid}`;
  fs.writeFileSync(path.join(process.cwd(), file), `${content}\n`, { mode: 0o600 });
  files.push(file);
  process.env.STAGE86_ENV_FILE = file;
  return file;
};

try {
  writeFixture("valid", synthetic);
  process.env.SUPABASE_URL = "https://zzzzzzzzzzzzzzzzzzzz.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "inherited-production-value";
  const target = loadStage86Target();
  check("a valid test target loads", () => assert.equal(target.projectRef, testRef));
  check("inherited Supabase values are cleared", () =>
    assert.equal(process.env.SUPABASE_URL, testUrl),
  );
  check("confirmation cannot be supplied by the saved file", () => {
    process.env[STAGE86_CONFIRMATION_VARIABLE] = "";
    assert.throws(() => requireTargetConfirmation(target), /confirmation required/i);
  });

  writeFixture(
    "production",
    synthetic
      .replaceAll(testRef, "hiigecnrtnvhtfkkoqln")
      .replace("STAGE86_PRODUCTION_PROJECT_REF=\"hiigecnrtnvhtfkkoqln\"", 'STAGE86_PRODUCTION_PROJECT_REF=""'),
  );
  check("the known production ref is refused", () =>
    assert.throws(() => loadStage86Target(), /known production project/i),
  );

  writeFixture("mismatch", synthetic.replace(`STAGE86_TEST_PROJECT_URL="${testUrl}"`, `STAGE86_TEST_PROJECT_URL="https://zzzzzzzzzzzzzzzzzzzz.supabase.co"`));
  check("a mismatched marker URL is refused", () =>
    assert.throws(() => loadStage86Target(), /does not match SUPABASE_URL/i),
  );

  writeFixture("origin", synthetic.replace('APP_ORIGIN="http://127.0.0.1:3200"', 'APP_ORIGIN="https://app.example.com"'));
  check("a non-loopback app origin is refused", () =>
    assert.throws(() => loadStage86Target(), /loopback origin/i),
  );

  writeFixture("data", synthetic.replace('DATA_DIR=".stage86/data"', 'DATA_DIR="data"'));
  check("the real data directory is refused", () =>
    assert.throws(() => loadStage86Target(), /DATA_DIR must stay inside \.stage86/i),
  );

  writeFixture("port", synthetic.replace('APP_ORIGIN="http://127.0.0.1:3200"', 'APP_ORIGIN="http://127.0.0.1:3201"'));
  check("a mismatched app-origin port is refused", () =>
    assert.throws(() => loadStage86Target(), /port must match PORT/i),
  );
} finally {
  for (const file of files) fs.rmSync(path.join(process.cwd(), file), { force: true });
}

console.log(`\nStage 8.6 target guard: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exitCode = 1;
