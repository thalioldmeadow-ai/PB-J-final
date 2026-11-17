#!/usr/bin/env node
/**
 * Encrypted local backup of DATA_DIR (no upload, no cloud account).
 *
 * This backs up the server-side JSON state only — session revocations, AI
 * credits/usage/settings and the local admin audit. Journal ciphertext lives in
 * Supabase, not here. The passphrase is read from PBJ_BACKUP_PASSPHRASE and is
 * never printed, written to disk or passed on the command line.
 *
 * Format (PBJBAK1):
 *   magic "PBJBAK1" | salt 16 | iv 12 | ciphertext | GCM tag 16
 * AES-256-GCM with PBKDF2-SHA256 (600,000 iterations). The tag authenticates
 * the ciphertext, so a wrong passphrase or modified archive is rejected instead
 * of yielding corrupt JSON. The magic and salt/IV are checked before decryption.
 *
 * Usage:
 *   PBJ_BACKUP_PASSPHRASE='…' node scripts/backup-data-dir.mjs \
 *     --data-dir /var/data --out ./backups
 *
 * Output: <out>/pbj-data-<UTC timestamp>.tar.gz.enc plus a .sha256 file, both
 * mode 0600. The checksum records only the archive's basename, so the pair can
 * be moved to another directory (or another machine) and still verify.
 */

import { createCipheriv, createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAGIC = Buffer.from("PBJBAK1", "utf8");
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KDF_ITERATIONS = 600_000;

const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(name);
  return index > -1 && args[index + 1] ? args[index + 1] : "";
};

class BackupError extends Error {}

const fail = (message) => {
  throw new BackupError(message);
};

const dataDir = path.resolve(flag("--data-dir") || process.env.DATA_DIR || "data");
const outDir = path.resolve(flag("--out") || path.join(process.cwd(), "backups"));
const passphrase = process.env.PBJ_BACKUP_PASSPHRASE || "";

const isInside = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
};

const removeQuietly = (target, label) => {
  if (!target) return true;
  try {
    fs.rmSync(target, { recursive: true, force: true });
    return true;
  } catch (error) {
    console.error(`WARN: could not remove ${label}: ${error.message}`);
    return false;
  }
};

const run = (bin, argv, label, env = process.env) => {
  const result = spawnSync(bin, argv, { encoding: "utf8", env });
  if (result.error) fail(`${label} could not start: ${result.error.message}`);
  if (result.status !== 0) {
    const detail = (result.stderr || "").trim() || `exit status ${result.status}`;
    fail(`${label} failed: ${detail}`);
  }
};

const sha256 = (file) => {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    let bytes = 0;
    while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytes));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
};

const walk = (dir) =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.name.endsWith(".tmp") || entry.name.startsWith(".write-probe-")) return [];
      if (entry.isDirectory()) return walk(full);
      return entry.isFile() ? [full] : [];
    });

const encryptArchive = (plaintext, passphraseText) => {
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = pbkdf2Sync(passphraseText, salt, KDF_ITERATIONS, 32, "sha256");
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, ciphertext, cipher.getAuthTag()]);
};

const createBackup = () => {
  if (!passphrase || passphrase.length < 16) {
    fail("set PBJ_BACKUP_PASSPHRASE to a strong passphrase (at least 16 characters)");
  }
  if (!fs.existsSync(dataDir) || !fs.statSync(dataDir).isDirectory()) {
    fail(`data directory does not exist: ${dataDir}`);
  }
  // A backup written under the directory it archives would include earlier
  // backups on the next run and could grow without bound.
  if (isInside(dataDir, outDir)) {
    fail("--out must be outside --data-dir (recursive backups are refused)");
  }

  const files = walk(dataDir);
  if (files.length === 0) {
    console.log("WARN: data directory is empty; writing an empty-state backup");
  }

  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const encrypted = path.join(outDir, `pbj-data-${stamp}.tar.gz.enc`);
  const checksum = `${encrypted}.sha256`;
  let staging = "";
  let failure = null;

  try {
    staging = fs.mkdtempSync(path.join(os.tmpdir(), "pbj-data-backup-"));
    fs.chmodSync(staging, 0o700);
    const plaintext = path.join(staging, "data.tar.gz");

    run("tar", ["-czf", plaintext, "-C", dataDir, "."], "tar");

    const fault = process.env.NODE_ENV === "test" ? process.env.PBJ_BACKUP_TEST_FAULT || "" : "";
    if (fault === "encrypt") {
      fs.writeFileSync(encrypted, Buffer.from("partial"), { mode: 0o600 });
      fail("simulated encryption failure");
    }

    const payload = encryptArchive(fs.readFileSync(plaintext), passphrase);
    fs.writeFileSync(encrypted, payload, { mode: 0o600 });
    fs.chmodSync(encrypted, 0o600);

    // Test-only fault injection so the checksum failure path can be exercised
    // without corrupting the filesystem or requiring a real hash failure.
    if (fault === "checksum") fail("simulated checksum failure");

    const digest = sha256(encrypted);
    fs.writeFileSync(checksum, `${digest}  ${path.basename(encrypted)}\n`, { mode: 0o600 });
  } catch (error) {
    failure = error;
  }

  // Always remove the plaintext archive, on success and on every failure.
  const stagingRemoved = removeQuietly(staging, "plaintext staging directory");

  if (failure) {
    // A failed encryption or checksum write may have left a partial file.
    removeQuietly(encrypted, "partial encrypted archive");
    removeQuietly(checksum, "partial checksum file");
    fail(failure.message);
  }
  if (!stagingRemoved) {
    // Never report success with an unencrypted archive on disk.
    removeQuietly(encrypted, "encrypted archive");
    removeQuietly(checksum, "checksum file");
    fail("could not remove the plaintext staging directory; backup discarded");
  }

  return {
    ok: true,
    format: "pbj-backup-v2-aes-256-gcm",
    files: files.length,
    archive: encrypted,
    checksum,
    bytes: fs.statSync(encrypted).size,
    note: "AES-256-GCM. Verify the checksum before decrypting; copy offsite yourself. This script never uploads.",
  };
};

try {
  const summary = createBackup();
  console.log(JSON.stringify(summary, null, 2));
} catch (error) {
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  // Cleanup has already run; exit non-zero without skipping it.
  process.exitCode = 1;
}
