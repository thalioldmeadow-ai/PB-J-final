/**
 * DATA_DIR backup and restore tests using disposable local data only.
 *
 * Run with: npm run backup:test
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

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

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pbj-backup-test-"));
const dataDir = path.join(root, "data");
const outDir = path.join(root, "backups");
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(dataDir, "supabase-sessions.json"), '{"version":1,"sessions":{},"users":{}}', {
  mode: 0o600,
});
fs.writeFileSync(path.join(dataDir, "auth.json"), '{"version":1,"accounts":{}}', { mode: 0o600 });
fs.writeFileSync(path.join(dataDir, "ignored.tmp"), "temporary", { mode: 0o600 });

const passphrase = "test-passphrase-not-a-real-secret-1234";
const backupScript = path.join(process.cwd(), "scripts", "backup-data-dir.mjs");
const restoreScript = path.join(process.cwd(), "scripts", "restore-data-dir.mjs");

const hashFile = (file: string): string =>
  createHash("sha256").update(fs.readFileSync(file)).digest("hex");

const readChecksum = (checksumFile: string): { digest: string; name: string } => {
  const [digest, name] = fs.readFileSync(checksumFile, "utf8").trim().split(/\s+/);
  return { digest, name };
};

/** Verify the checksum exactly as a user would after relocating the pair. */
const verifyChecksum = (dir: string, checksumFile: string): boolean => {
  const { digest, name } = readChecksum(checksumFile);
  const archive = path.join(dir, name);
  return name === path.basename(archive) && fs.existsSync(archive) && hashFile(archive) === digest;
};

const runBackup = (dir: string, env: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, [backupScript, "--data-dir", dataDir, "--out", dir], {
    encoding: "utf8",
    env: { ...process.env, PBJ_BACKUP_PASSPHRASE: passphrase, ...env },
  });

const runRestore = (archive: string, target: string, env: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, [restoreScript, "--archive", archive, "--target", target], {
    encoding: "utf8",
    env: { ...process.env, PBJ_BACKUP_PASSPHRASE: passphrase, ...env },
  });

const stagingDirs = (): Set<string> =>
  new Set(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("pbj-data-backup-") || name.startsWith("pbj-restore-")));

const checkNoNewStaging = (before: Set<string>) => {
  const leaked = [...stagingDirs()].filter((name) => !before.has(name));
  check("failure leaves no plaintext staging directory", leaked.length === 0, leaked);
};

const checkNoOutputs = (dir: string) => {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  check(
    "failed backup leaves no encrypted or checksum output",
    files.every((name) => !name.endsWith(".enc") && !name.endsWith(".sha256")),
    files,
  );
};

const makeFakeTar = (): string => {
  const dir = fs.mkdtempSync(path.join(root, "fake-tar-"));
  fs.writeFileSync(path.join(dir, "tar"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  return dir;
};

// ------------------------------------------------------------ happy path
const result = runBackup(outDir);
check("backup script exits successfully", result.status === 0, result.stderr);
check("backup output never prints the passphrase", !`${result.stdout}${result.stderr}`.includes(passphrase));

const summary = JSON.parse(result.stdout.trim()) as {
  ok: boolean;
  format: string;
  files: number;
  archive: string;
  checksum: string;
};
check("backup declares the authenticated format", summary.format === "pbj-backup-v2-aes-256-gcm", summary.format);
check("two real data files are backed up", summary.files === 2, summary.files);
check("temporary files are excluded from the backup", !fs.existsSync(path.join(outDir, "ignored.tmp")));
check("archive is written with mode 0600", (fs.statSync(summary.archive).mode & 0o777) === 0o600);
check("checksum file is mode 0600", (fs.statSync(summary.checksum).mode & 0o777) === 0o600);

const magic = fs.readFileSync(summary.archive).subarray(0, 7).toString("utf8");
check("archive starts with the PBJBAK1 magic", magic === "PBJBAK1", magic);
check("archive is not plaintext tar data", !fs.readFileSync(summary.archive).subarray(0, 2).equals(Buffer.from([0x1f, 0x8b])));

const checksumEntry = readChecksum(summary.checksum);
check("checksum is a 64-character SHA-256 hex digest", /^[0-9a-f]{64}$/.test(checksumEntry.digest), checksumEntry);
check("checksum records only the archive basename", checksumEntry.name === path.basename(summary.archive), checksumEntry.name);
check("checksum contains no directory separator", !checksumEntry.name.includes("/") && !checksumEntry.name.includes("\\"));
check("checksum verifies in place", verifyChecksum(outDir, summary.checksum));

// ------------------------------------------------------- relocation
const movedDir = path.join(root, "moved-backups");
fs.renameSync(outDir, movedDir);
const movedArchive = path.join(movedDir, path.basename(summary.archive));
const movedChecksum = path.join(movedDir, path.basename(summary.checksum));
check("checksum verifies after relocating the backup pair", verifyChecksum(movedDir, movedChecksum));

// --------------------------------------------------------- restore
const restoredDir = path.join(root, "restored");
const restore = runRestore(movedArchive, restoredDir);
check("backup restores into a separate empty directory", restore.status === 0, restore.stderr);
check("restore output never prints the passphrase", !`${restore.stdout}${restore.stderr}`.includes(passphrase));

const restoredFile = path.join(restoredDir, "supabase-sessions.json");
check("restored file exists", fs.existsSync(restoredFile));
check(
  "restored content matches the original",
  fs.readFileSync(restoredFile, "utf8") === fs.readFileSync(path.join(dataDir, "supabase-sessions.json"), "utf8"),
);
check("restored file keeps mode 0600", (fs.statSync(restoredFile).mode & 0o777) === 0o600);
check(
  "the original data is untouched",
  fs.readFileSync(path.join(dataDir, "supabase-sessions.json"), "utf8") ===
    '{"version":1,"sessions":{},"users":{}}',
);

const nonEmpty = path.join(root, "non-empty");
fs.mkdirSync(nonEmpty);
fs.writeFileSync(path.join(nonEmpty, "keep.txt"), "keep");
const refusedOverwrite = runRestore(movedArchive, nonEmpty);
check("restore refuses a non-empty target", refusedOverwrite.status === 1, refusedOverwrite.stderr);
check("the non-empty target is unchanged", fs.readFileSync(path.join(nonEmpty, "keep.txt"), "utf8") === "keep");

// ------------------------------------------- wrong key and tampering
const wrongKeyTarget = path.join(root, "wrong-key");
const wrongKey = runRestore(movedArchive, wrongKeyTarget, {
  PBJ_BACKUP_PASSPHRASE: "wrong-passphrase-also-long-enough",
});
check("a wrong passphrase fails authentication", wrongKey.status === 1, wrongKey.stderr);
check("a wrong passphrase is reported as authentication failure", /AUTHENTICATION FAILED/.test(wrongKey.stderr), wrongKey.stderr);
check(
  "a wrong passphrase does not leave a restored directory",
  !fs.existsSync(wrongKeyTarget) || fs.readdirSync(wrongKeyTarget).length === 0,
);

const tampered = path.join(root, "tampered.enc");
fs.copyFileSync(movedArchive, tampered);
const tamperedBytes = fs.readFileSync(tampered);
tamperedBytes[tamperedBytes.length - 20] ^= 0xff;
fs.writeFileSync(tampered, tamperedBytes);
const tamperedChecksum = path.join(root, "tampered.enc.sha256");
fs.writeFileSync(tamperedChecksum, `${hashFile(tampered)}  tampered.enc\n`, { mode: 0o600 });
const tamperedTarget = path.join(root, "tampered-target");
const tamperedRestore = runRestore(tampered, tamperedTarget);
check("a tampered archive fails restore", tamperedRestore.status === 1, tamperedRestore.stderr);
check("tampering is detected by the GCM authentication tag", /AUTHENTICATION FAILED/.test(tamperedRestore.stderr), tamperedRestore.stderr);

const truncated = path.join(root, "truncated.enc");
fs.writeFileSync(truncated, Buffer.concat([Buffer.from("PBJBAK1"), Buffer.from("short")]));
const truncatedChecksum = path.join(root, "truncated.enc.sha256");
fs.writeFileSync(truncatedChecksum, `${hashFile(truncated)}  truncated.enc\n`, { mode: 0o600 });
const truncatedRestore = runRestore(truncated, path.join(root, "truncated-target"));
check("a truncated archive is rejected", truncatedRestore.status === 1, truncatedRestore.stderr);
check("the truncated archive error names the format", /not a PBJBAK1 archive/.test(truncatedRestore.stderr), truncatedRestore.stderr);

const badChecksumArchive = path.join(root, "bad-checksum.enc");
fs.copyFileSync(movedArchive, badChecksumArchive);
const badChecksum = path.join(root, "bad-checksum.sha256");
fs.writeFileSync(badChecksum, `${"0".repeat(64)}  bad-checksum.enc\n`, { mode: 0o600 });
const mismatch = spawnSync(
  process.execPath,
  [restoreScript, "--archive", badChecksumArchive, "--target", path.join(root, "bad-checksum-target"), "--checksum", badChecksum],
  { encoding: "utf8", env: { ...process.env, PBJ_BACKUP_PASSPHRASE: passphrase } },
);
check("a checksum mismatch blocks restore before decryption", mismatch.status === 1 && /CHECKSUM MISMATCH/.test(mismatch.stderr), mismatch.stderr);

// ------------------------------------------- archive creation failure
{
  const before = stagingDirs();
  const failedOut = path.join(root, "failed-tar");
  const fakePath = makeFakeTar();
  const failed = runBackup(failedOut, { PATH: `${fakePath}:${process.env.PATH || ""}` });
  check("a tar failure exits non-zero", failed.status === 1, failed.stderr);
  check("a tar failure is reported", /FAIL: tar failed/.test(failed.stderr), failed.stderr);
  checkNoNewStaging(before);
  checkNoOutputs(failedOut);
}

// -------------------------------------------------- encryption failure
{
  const before = stagingDirs();
  const failedOut = path.join(root, "failed-encrypt");
  const failed = runBackup(failedOut, { NODE_ENV: "test", PBJ_BACKUP_TEST_FAULT: "encrypt" });
  check("an encryption failure exits non-zero", failed.status === 1, failed.stderr);
  check("an encryption failure is reported", /FAIL: simulated encryption failure/.test(failed.stderr), failed.stderr);
  checkNoNewStaging(before);
  checkNoOutputs(failedOut);
}

// ----------------------------------------------------- checksum failure
{
  const before = stagingDirs();
  const failedOut = path.join(root, "failed-checksum");
  const failed = runBackup(failedOut, { NODE_ENV: "test", PBJ_BACKUP_TEST_FAULT: "checksum" });
  check("a checksum failure exits non-zero", failed.status === 1, failed.stderr);
  check("a checksum failure is reported", /FAIL: simulated checksum failure/.test(failed.stderr), failed.stderr);
  checkNoNewStaging(before);
  checkNoOutputs(failedOut);
}

// ---------------------------------------------- recursive output refusal
{
  const nested = path.join(dataDir, "nested-backups");
  const refused = runBackup(nested);
  check("an output directory inside DATA_DIR is refused", refused.status === 1, refused.stderr);
  check("the refusal explains the recursive risk", /outside --data-dir/.test(refused.stderr), refused.stderr);
  check("no nested output directory is created", !fs.existsSync(nested));
}

// ------------------------------------------------- missing passphrase
const missingPassphrase = spawnSync(
  process.execPath,
  [backupScript, "--data-dir", dataDir, "--out", path.join(root, "no-pass")],
  { encoding: "utf8", env: { ...process.env, PBJ_BACKUP_PASSPHRASE: "" } },
);
check("a missing passphrase fails safely", missingPassphrase.status === 1);
check(
  "the failure does not create an archive",
  !fs.existsSync(path.join(root, "no-pass")) ||
    fs.readdirSync(path.join(root, "no-pass")).length === 0,
);

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
