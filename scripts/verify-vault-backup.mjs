#!/usr/bin/env node
/**
 * Read-only verifier for an exported browser vault.
 *
 * Interactive (recommended):
 *   node scripts/verify-vault-backup.mjs /path/to/browser-local-storage.json
 *   The password is typed at a prompt with terminal echo disabled.
 *
 * Optional report (counts only, never vault content or the password):
 *   node scripts/verify-vault-backup.mjs <backup> --report /path/to/report.txt
 *
 * Non-interactive (automation only):
 *   printf '%s' "$PASSWORD" | node scripts/verify-vault-backup.mjs <backup>
 *
 * The password is never read from argv, never exported, never written, and never sent over
 * a network: this module imports only node:fs, node:child_process, node:readline and
 * node:crypto. /bin/stty is used solely to toggle terminal echo.
 */

import fs from "node:fs";
import { execFileSync } from "node:child_process";
import readline from "node:readline";
import { webcrypto as crypto } from "node:crypto";

const CHECK_TEXT = "serene-vault-check";
const VAULT_PREFIX = "serene.vault.v1.";
const ACCOUNTS_KEY = "serene.accounts.v1";

const b64 = (value) => Uint8Array.from(Buffer.from(value, "base64"));

const decryptText = async (key, payload) => {
  const bytes = b64(payload);
  if (bytes.length < 13) throw new Error("ciphertext is too short");
  const iv = bytes.slice(0, 12);
  const cipher = bytes.slice(12);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipher);
  return new TextDecoder().decode(plain);
};

const deriveKey = async (password, salt, iterations) => {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
};

const readPassword = async () => {
  if (!process.stdin.isTTY) {
    return fs.readFileSync(0, "utf8").replace(/\r?\n$/, "");
  }
  const setEcho = (on) => {
    try {
      execFileSync("/bin/stty", [on ? "echo" : "-echo"], {
        stdio: [process.stdin, "ignore", "ignore"],
      });
    } catch {
      // The terminal is gone; nothing to restore.
    }
  };
  const onSignal = () => {
    setEcho(true);
    process.stdout.write("\n");
    process.exit(130);
  };
  process.once("SIGINT", onSignal);
  process.stdout.write("Vault password (typing is hidden), then press Enter:\n> ");
  setEcho(false);
  try {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: false,
    });
    const answer = await new Promise((resolve) => rl.question("", resolve));
    rl.close();
    return answer;
  } finally {
    process.removeListener("SIGINT", onSignal);
    setEcho(true);
    process.stdout.write("\n");
  }
};

const summarize = (parsed) => {
  let objects = 0;
  let withId = 0;
  let duplicates = 0;
  let malformed = 0;
  const seen = new Set();
  for (const record of parsed) {
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      malformed += 1;
      continue;
    }
    objects += 1;
    if (typeof record.id === "string" && record.id.length > 0) {
      withId += 1;
      if (seen.has(record.id)) duplicates += 1;
      else seen.add(record.id);
    }
  }
  return { objects, withId, duplicates, malformed };
};

const args = process.argv.slice(2);
let backupPath = "";
let reportPath = "";
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--report") {
    reportPath = args[index + 1] ?? "";
    index += 1;
  } else if (!backupPath) {
    backupPath = args[index];
  }
}

if (!backupPath) {
  console.error(
    "Usage: node scripts/verify-vault-backup.mjs <browser-local-storage.json> [--report <file>]",
  );
  process.exit(2);
}

let stat;
try {
  stat = fs.statSync(backupPath, { throwIfNoEntry: false });
} catch {
  stat = undefined;
}
if (!stat?.isFile()) {
  console.error("The backup path is not a readable regular file.");
  process.exit(2);
}

const summary = [];
const say = (line) => {
  console.log(line);
  summary.push(line);
};

const finish = (status) => {
  if (reportPath) {
    const body =
      [
        `Vault backup verification — ${new Date().toISOString()}`,
        `Backup: ${backupPath}`,
        ...summary,
        `Result: ${status === 0 ? "PASS" : "FAIL"}`,
        "Report contains counts only; no vault content and no password.",
      ].join("\n") + "\n";
    try {
      fs.writeFileSync(reportPath, body, { mode: 0o600 });
      console.log(`Report written to ${reportPath}`);
    } catch (error) {
      console.error(`Could not write the report: ${error.message}`);
    }
  }
  process.exit(status);
};

const password = await readPassword();
if (!password) {
  console.error("No password was supplied.");
  process.exit(2);
}

let backup;
try {
  backup = JSON.parse(fs.readFileSync(backupPath, "utf8"));
} catch (error) {
  console.error(`Could not read the vault backup: ${error.message}`);
  process.exit(2);
}

const keys = backup?.keys;
if (!keys || typeof keys !== "object") {
  console.error("The backup does not contain a keys object.");
  process.exit(2);
}

const rawAccounts = keys[ACCOUNTS_KEY];
if (!rawAccounts) {
  console.error("The backup does not contain serene.accounts.v1.");
  process.exit(2);
}

let accounts;
try {
  accounts = JSON.parse(rawAccounts);
} catch {
  console.error("The account record is not valid JSON.");
  process.exit(2);
}

if (!Array.isArray(accounts) || accounts.length === 0) {
  console.error("No local accounts are present in the backup.");
  finish(1);
}

let matched = false;
const totals = { collections: 0, records: 0, objects: 0, duplicates: 0, malformed: 0 };
let failures = 0;

for (let index = 0; index < (accounts?.length ?? 0); index += 1) {
  const account = accounts[index];
  if (!account?.id || !account?.salt || !account?.check) continue;

  const iterations = Number(account.iterations) || 600_000;
  let key;
  try {
    key = await deriveKey(password, b64(account.salt), iterations);
    const check = await decryptText(key, account.check);
    if (check !== CHECK_TEXT) throw new Error("check value mismatch");
  } catch {
    say(`ACCOUNT ${index}: password rejected`);
    continue;
  }

  matched = true;
  say(`ACCOUNT ${index}: password accepted (${iterations} PBKDF2 iterations)`);

  const prefix = `${VAULT_PREFIX}${account.id}.`;
  let collections = 0;
  let records = 0;
  let foreignKeys = 0;
  let markers = 0;

  for (const [name, ciphertext] of Object.entries(keys)) {
    if (!name.startsWith(VAULT_PREFIX)) continue;
    if (!name.startsWith(prefix)) {
      foreignKeys += 1;
      continue;
    }
    if (name.endsWith(".__adopted")) {
      markers += 1;
      continue;
    }
    try {
      const plain = await decryptText(key, ciphertext);
      const parsed = JSON.parse(plain);
      if (!Array.isArray(parsed)) throw new Error("decrypted value is not an array");
      const stats = summarize(parsed);
      say(
        `VAULT_OK ${name.slice(prefix.length)}: ${parsed.length} record(s), ` +
          `${stats.objects} object(s), ${stats.withId} with id, ` +
          `${stats.duplicates} duplicate id(s), ${stats.malformed} malformed`,
      );
      collections += 1;
      records += parsed.length;
      totals.collections += 1;
      totals.records += parsed.length;
      totals.objects += stats.objects;
      totals.duplicates += stats.duplicates;
      totals.malformed += stats.malformed;
      if (stats.malformed > 0) failures += 1;
    } catch (error) {
      say(`VAULT_FAIL ${name.slice(prefix.length)}: ${error.message}`);
      failures += 1;
    }
  }

  say(
    `ACCOUNT_OK ${index}: ${collections} collection(s), ${records} record(s), ` +
      `${markers} marker(s) skipped, ${foreignKeys} key(s) for other accounts`,
  );
}

if (!matched) {
  console.error("No account matched the supplied password. The backup was not modified.");
  finish(1);
}

say(
  `TOTALS: ${totals.collections} collection(s), ${totals.records} record(s), ` +
    `${totals.objects} object(s), ${totals.duplicates} duplicate id(s), ${totals.malformed} malformed`,
);

if (failures > 0) {
  console.error("Some vault collections failed integrity checks; the backup was not modified.");
  finish(1);
}

say("VAULT_VERIFY_OK");
finish(0);
