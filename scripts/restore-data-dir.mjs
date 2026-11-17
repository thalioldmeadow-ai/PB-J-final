#!/usr/bin/env node
/**
 * Restore a DATA_DIR backup produced by backup-data-dir.mjs.
 *
 * Safety properties:
 *   * verifies the adjacent .sha256 (or --checksum) before touching the archive;
 *   * authenticates with AES-256-GCM, so a wrong passphrase or modified file
 *     fails instead of extracting garbage;
 *   * extracts into an explicit, empty target directory; it never defaults to
 *     the live DATA_DIR and never overwrites a non-empty directory;
 *   * removes the decrypted tar from the temp directory on success and failure.
 *
 * Usage:
 *   PBJ_BACKUP_PASSPHRASE='…' node scripts/restore-data-dir.mjs \
 *     --archive backups/pbj-data-<UTC>.tar.gz.enc --target /tmp/pbj-restore
 */

import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";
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

class RestoreError extends Error {}
const fail = (message) => {
  throw new RestoreError(message);
};

const archive = path.resolve(flag("--archive"));
const target = path.resolve(flag("--target"));
const checksumFile = path.resolve(flag("--checksum") || `${archive}.sha256`);
const passphrase = process.env.PBJ_BACKUP_PASSPHRASE || "";

const removeQuietly = (targetPath, label) => {
  if (!targetPath) return;
  try {
    fs.rmSync(targetPath, { recursive: true, force: true });
  } catch (error) {
    console.error(`WARN: could not remove ${label}: ${error.message}`);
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

const verifyChecksum = () => {
  if (!fs.existsSync(checksumFile)) fail(`checksum file not found: ${checksumFile}`);
  const line = fs.readFileSync(checksumFile, "utf8").trim();
  const [expected, name] = line.split(/\s+/);
  if (!/^[0-9a-f]{64}$/.test(expected || "")) fail("checksum file is malformed");
  if (name && name !== path.basename(archive)) {
    fail("checksum file does not reference this archive");
  }
  if (sha256(archive) !== expected) {
    fail("CHECKSUM MISMATCH: the archive is corrupted or was altered; stop and use another copy");
  }
};

const decrypt = (payload) => {
  const minimum = MAGIC.length + SALT_BYTES + IV_BYTES + TAG_BYTES;
  if (payload.length < minimum || !payload.subarray(0, MAGIC.length).equals(MAGIC)) {
    fail("not a PBJBAK1 archive (or it is truncated)");
  }
  let offset = MAGIC.length;
  const salt = payload.subarray(offset, (offset += SALT_BYTES));
  const iv = payload.subarray(offset, (offset += IV_BYTES));
  const tag = payload.subarray(payload.length - TAG_BYTES);
  const ciphertext = payload.subarray(offset, payload.length - TAG_BYTES);
  const key = pbkdf2Sync(passphrase, salt, KDF_ITERATIONS, 32, "sha256");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    fail("AUTHENTICATION FAILED: wrong passphrase or corrupted archive");
  }
};

const main = () => {
  if (!passphrase || passphrase.length < 16) {
    fail("set PBJ_BACKUP_PASSPHRASE to the backup passphrase (at least 16 characters)");
  }
  if (!archive || !fs.existsSync(archive) || !fs.statSync(archive).isFile()) {
    fail("--archive must point to an existing .enc file");
  }
  if (!target || target === path.parse(target).root) {
    fail("--target must be an explicit restore directory, not the filesystem root");
  }
  if (fs.existsSync(target)) {
    if (!fs.statSync(target).isDirectory()) fail("--target exists but is not a directory");
    if (fs.readdirSync(target).length > 0) fail("--target must be empty; refusing to overwrite existing files");
  }

  verifyChecksum();
  const plaintext = decrypt(fs.readFileSync(archive));

  let staging = "";
  try {
    staging = fs.mkdtempSync(path.join(os.tmpdir(), "pbj-restore-"));
    fs.chmodSync(staging, 0o700);
    const tarFile = path.join(staging, "data.tar.gz");
    fs.writeFileSync(tarFile, plaintext, { mode: 0o600 });

    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    const tar = spawnSync("tar", ["-xzf", tarFile, "-C", target], { encoding: "utf8" });
    if (tar.status !== 0) {
      fail(`tar failed: ${(tar.stderr || "").trim() || `exit status ${tar.status}`}`);
    }
  } catch (error) {
    removeQuietly(staging, "plaintext restore staging directory");
    throw error;
  }

  removeQuietly(staging, "plaintext restore staging directory");
  return {
    ok: true,
    restoredTo: target,
    files: fs.readdirSync(target).length,
    note: "Restore verified into an empty target. Review before copying anything into a live DATA_DIR.",
  };
};

try {
  console.log(JSON.stringify(main(), null, 2));
} catch (error) {
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
