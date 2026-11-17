# Backup and recovery runbook

**Last verified:** 5 November 2026  
**Backup root:** `/Users/188961/Downloads/PBJ-Gate-A-Backups/20261105T052703Z`  
**Restore rehearsal:** `/Users/188961/Downloads/PBJ-Gate-A-Restore/20261105T052703Z`  
**Git commit backed up:** `ed50ec4e1ae9120a3f6383a8c8fcaeed560aae38`  
**Private archive cipher:** AES-256-CBC with PBKDF2 (310,000 iterations)  
**Keychain service:** `pbj-gate-a-backup-20261105T052703Z`  
**Keychain account:** the macOS login account (`$USER`)

This runbook covers the application source and local data. It does not replace the
separate hosted-Supabase database backup and restore drill still tracked as task 2.13.

## What is in the backup

| File | Contents |
|---|---|
| `app-source.tar.gz` | The application source tree with 198 files: `src/`, `server.ts`, scripts, tests, docs, config templates, and all 9 Supabase migrations. |
| `app-source-tested.tar.gz` | The 194-file source archive used for the restore/build rehearsal before the tracker and this runbook were added. |
| `app-history.bundle` | Complete Git history. `git bundle verify` reports 4 refs and a complete history, including the initial commit and the local `main` HEAD. |
| `app-file-list.txt` | Every path inside `app-source.tar.gz`, including working-tree documentation that is not yet committed. |
| `private-data.tar.gz.enc` | Encrypted private archive containing 8 files: `.env`, the three JSON ledgers, the browser-vault export, and the previous local backup. |
| `private-files.sha256` | SHA-256 checksums for every plaintext file inside the private archive. |
| `backup-metadata.txt` | Creation time, commit, encryption and Keychain metadata. |
| `GATE-A-VERIFICATION.md` | Backup and restore evidence, including checksums and command results. |
| `supabase-database.tar.gz.enc` | Partial logical export of the hosted Supabase project: 20 public tables, one auth user record, 9 migrations and a catalog inventory. Encrypted with a separate Keychain service; see `docs/database-backup-restore.md`. |
| `supabase-full.tar.gz.enc` | Row-level export over the session pooler: all 20 public tables plus `auth.users`, `auth.identities` and `auth.mfa_factors`, password hashes included, with a per-table SHA-256 manifest. |
| `supabase-pgdump.tar.gz.enc` | Primary hosted backup from `pg_dump` 18.6: public and auth schema DDL, COPY data (12 public rows, 2 auth rows), 16 cluster roles. |

The app archive deliberately excludes `node_modules/`, `dist/`, `.env`, `data/*.json`,
`.git/`, browser storage, temporary files and caches. Those are either reproducible
from `package-lock.json` or belong in the encrypted private archive.

The private archive contains:

- `.env` (server configuration and credentials; never commit this file)
- `data/auth.json`
- `data/ai-credits.json` (inside `DATA_DIR` when that variable is set; Render: `/var/data`)
- `data/ai-usage.json`
- `browser-local-storage.json` (app-owned localStorage, including encrypted vault records)
- `local-backups/phase1-20261103T234741Z/` (the previous local backup, 3 files)

## Security rules

1. The app archive contains no `.env`, JSON ledgers, browser storage, build output or
   `node_modules`. This was checked before and after restore.
2. The private archive is encrypted. Its key is stored in the macOS Keychain, not in
   the backup directory.
3. The backup root is mode `0700`; the encrypted archive and checksum files are mode
   `0600`.
4. Do not store the Keychain password or a plaintext copy of `.env` beside the backup.
   Keep a recovery copy of the key in a separate password manager or offline safe.
5. If the Keychain item is lost, the private archive cannot be recovered.
6. Never copy `.env`, `data/*.json` or browser-local storage into Git.

The browser vault export is not a plaintext journal. It contains the existing
AES-GCM ciphertext plus the local account salt/check metadata. The original account
password is still required to decrypt it.

## Production DATA_DIR backups (Stage 8.3)

`scripts/backup-data-dir.mjs` encrypts the server's persistent JSON state locally. It is the
production companion to the historical archive above: no upload, no cloud account, no plaintext
copy left behind.

```bash
PBJ_BACKUP_PASSPHRASE='<from-password-manager>' \
  node scripts/backup-data-dir.mjs --data-dir /var/data --out ./backups
```

- Backs up `supabase-sessions.json`, `auth.json`, `ai-credits.json`, `ai-usage.json`, the AI settings
  files and `admin-audit.json` if present. It excludes `*.tmp` and write probes.
- AES-256-CBC with PBKDF2 (310,000 iterations), a random salt, passphrase from the environment.
- Writes `pbj-data-<UTC>.tar.gz.enc` and `.sha256`, both mode 0600. The checksum is computed in
  Node (SHA-256) and contains only the archive basename, so the pair verifies after being moved.
- The plaintext staging archive is removed on success and on every failure; a partial encrypted or
  checksum file is removed when a step fails. The passphrase and file contents are never printed.
- The output directory must be outside `DATA_DIR`; recursive backups are refused.
- Tested with disposable data by `npm run backup:test`: encryption, checksum generation and
  relocation, tamper detection, permissions, restore, no-passphrase refusal, recursive-output
  refusal, and failure cleanup for tar, openssl and checksum errors.

Restore into a **disposable** directory first (never over the live mount). Verify the checksum
**before** decrypting, from the directory containing the backup pair:

```bash
cd /path/to/backup
sha256sum -c pbj-data-<UTC>.tar.gz.enc.sha256        # Linux
# shasum -a 256 -c pbj-data-<UTC>.tar.gz.enc.sha256  # macOS

openssl enc -d -aes-256-cbc -pbkdf2 -iter 310000 \
  -in pbj-data-<UTC>.tar.gz.enc -out /tmp/data.tar.gz -pass env:PBJ_BACKUP_PASSPHRASE
mkdir -p /tmp/pbj-restore && tar -xzf /tmp/data.tar.gz -C /tmp/pbj-restore
```

The checksum file records a relative filename, so verification still works after copying both files
to another directory or machine. A mismatch means the archive is corrupted or was altered: stop and
use another copy. Delete `/tmp/data.tar.gz` and `/tmp/pbj-restore` after the restore review.

Compare file names, sizes and permissions with the live `DATA_DIR`, then stop the service and copy
only after the owner approves. Starting with an empty `DATA_DIR` is safe: users are signed out, but
accounts and journal data live in Supabase.

### Recovery objectives

| Asset | Backup | RPO | RTO |
|---|---|---|---|
| Supabase database | Pro/Team daily backups + optional PITR; manual encrypted dumps on Free | 24 h on Pro daily; near-zero with PITR; up to the last manual dump on Free | 1–4 h (restore project or dump) |
| Render `DATA_DIR` | Render daily disk snapshots + manual encrypted export | 24 h snapshots; manual export is the tighter bound | 30–60 min (new service/disk + snapshot or export) |
| Source / Git | GitHub + existing Git bundle | Last push | Minutes |

### Loss scenarios

- **Render disk lost:** restore the latest Render disk snapshot (dashboard) or the last encrypted
  `DATA_DIR` export. Outstanding sessions, AI settings and legacy credit balances may revert to the
  snapshot; accounts, wallets and journal ciphertext in Supabase are unaffected. Users may need to
  sign in again.
- **Supabase data lost:** restore the hosted database from the provider backup or the encrypted
  dump, then confirm the schema, RLS and auth users. The disk's revocation file references user ids;
  stale entries expire naturally, and users sign in again. Never restore production data over the
  live project without approval.
- **Both lost:** restore Supabase first, then the disk; verify `/api/health`, `/api/ready`, sign-in and
  an administrator MFA session.

### Offsite storage (not configured)

A local encrypted backup on the Render disk or the operator's Mac is not disaster recovery. Offsite
storage needs an external account and therefore **owner approval**. Requirements for any provider:

- Object storage (S3/R2/B2) with server-side encryption or client-side encryption before upload, a
  dedicated bucket, and credentials stored in a password manager or the provider's secret store.
- A retention policy of at least 7 daily, 4 weekly and 12 monthly copies; lifecycle deletion only
  after the newest verified copy.
- Upload only the encrypted `.enc` file and its `.sha256`; never upload plaintext `DATA_DIR`.
- Uploads must run from a trusted machine or a scheduled job with its own credentials — not from the
  public web service.

Until that is approved, copy the encrypted archive to a separate physical drive manually and record
when it was last verified. Supabase backup retention is plan-dependent: Pro/Team/Enterprise have
provider-managed daily backups; Free projects require self-managed dumps. Confirm the project's plan
in the dashboard before launch.

## Prerequisites

- macOS with `security`, `openssl`, `tar` and `shasum`.
- Node.js 24 and npm 11 (the versions used for verification).
- The original account password, for the browser vault.
- Enough free disk space for `node_modules` and `dist` in the restore destination.
- A destination **outside** the live project.

## Restore the application

Do not restore over the working project. Use a separate directory.

```bash
BACKUP="/Users/188961/Downloads/PBJ-Gate-A-Backups/20261105T052703Z"
RESTORE="/Users/188961/Downloads/PBJ-Gate-A-Restore/manual-$(date -u +%Y%m%dT%H%M%SZ)"

mkdir -p "$RESTORE/private"
chmod 700 "$RESTORE" "$RESTORE/private"

tar -xzf "$BACKUP/app-source.tar.gz" -C "$RESTORE"
cd "$RESTORE/app"

npm ci
npm run lint
npm run build
```

The restored tree should contain, at minimum:

- `package.json` and `package-lock.json`
- `server.ts`
- `src/App.tsx`
- `.env.example`
- `.gitignore`
- `docs/development-tracker.md`
- `docs/deployment.md`
- `scripts/verify-vault-backup.mjs`
- `tests/ai-system.test.ts`
- 9 SQL files under `supabase/migrations/` (the count in the 5 November archive; the current repository has 12, which is not a restore failure)

Optional history restore:

```bash
git clone "$BACKUP/app-history.bundle" "$RESTORE/app-with-git"
git -C "$RESTORE/app-with-git" log -1 --oneline
```

The bundle contains the committed application history. The source archive contains
the working-tree documentation state at backup time.

## Restore the private data

Decrypt into the separate restore directory, then verify every file against the
recorded manifest before using it:

```bash
BACKUP="/Users/188961/Downloads/PBJ-Gate-A-Backups/20261105T052703Z"
RESTORE="/Users/188961/Downloads/PBJ-Gate-A-Restore/manual-$(date -u +%Y%m%dT%H%M%SZ)"
SERVICE="pbj-gate-a-backup-20261105T052703Z"

KEY=$(security find-generic-password -a "$USER" -s "$SERVICE" -w)
export PBJ_BACKUP_KEY="$KEY"

openssl enc -d -aes-256-cbc -pbkdf2 -iter 310000 \
  -in "$BACKUP/private-data.tar.gz.enc" \
  -out "$RESTORE/private-data.tar.gz" \
  -pass env:PBJ_BACKUP_KEY

unset KEY PBJ_BACKUP_KEY

tar -xzf "$RESTORE/private-data.tar.gz" -C "$RESTORE/private"
rm -f "$RESTORE/private-data.tar.gz"

(cd "$RESTORE/private" && shasum -a 256 -c "$BACKUP/private-files.sha256")
```

All eight lines from `shasum` must report `OK`.

Restore the server data only when you intend to run the restored copy:

```bash
cp "$RESTORE/private/.env" "$RESTORE/app/.env"
mkdir -p "$RESTORE/app/data"
cp "$RESTORE/private/data/"*.json "$RESTORE/app/data/"
chmod 600 "$RESTORE/app/.env" "$RESTORE/app/data/"*.json
```

The `local-backups/` directory is a historical copy; do not copy it over the restored
`data/` directory.

## Restore the browser vault

The encrypted journal, tasks, budget, conversations and other app data are stored in
the browser's `localStorage` under `serene.vault.v1.<account-id>.*`. They are not in
the server-side `data/` directory.

**The origin matters.** The verified export was taken from
`http://127.0.0.1:3100`. Restore it into that exact origin, or the app will not see the
keys. Do not use `http://localhost:3100` unless that was the original origin.

1. Open the restored app at `http://127.0.0.1:3100`.
2. Make a fresh export of any newer browser data before importing this older backup.
3. Open DevTools → Application → Local Storage, or the Console.
4. Paste the contents of `private/browser-local-storage.json` into the Console and
   import the app-owned keys:

```js
const backup = /* paste the parsed JSON object from browser-local-storage.json */;
for (const [key, value] of Object.entries(backup.keys)) {
  localStorage.setItem(key, value);
}
location.reload();
```

5. Sign in with the original account password. The password is not in the backup; it
   is required to derive the vault key.
6. Confirm the journal, credit wallet token and other vault-backed screens open.

Do not import `sessionStorage`; the export intentionally excludes the administrator
session token.

## Verify the vault backup without restoring it

The export can be checked read-only, without touching the app or the original vault:

```bash
read -s -p "Vault password: " VAULT_PASSWORD; echo
printf '%s' "$VAULT_PASSWORD" | node scripts/verify-vault-backup.mjs \
  "$BACKUP/private/browser-local-storage.json"
unset VAULT_PASSWORD
```

The script derives the vault key from the hidden stdin password and prints only account
indexes, collection names, record counts and character counts. It exits 0 with
`VAULT_VERIFY_OK` when every collection decrypts, and non-zero when the password is wrong
or a collection fails. It never writes to the backup or to `localStorage`. See
`docs/vault-recovery.md` for the full procedure.

## Verification checklist

After restoring:

```bash
cd "$RESTORE/app"
npm ci
npm run lint
npm run build
```

Expected results from the 5 November 2026 rehearsal:

- `npm ci`: 303 packages installed.
- `npm run lint`: passed.
- `npm run build`: passed; the existing CSS optimizer warning (`Unexpected end of input`)
  and the `import.meta` CommonJS warning remain, along with the large-chunk warning.
- `dist/` contains `index.html`, `404.html`, `server.cjs` and assets.
- Private archive: 8 of 8 SHA-256 checks pass.
- App archive secret scan: no `.env`, `data/*.json`, `node_modules/`, `dist/` or `.git/`.
- App archive: 198 files, with no `.github/workflows/` entry, because the incompatible
  Pages workflow was removed.
- Vault verifier: `VAULT_VERIFY_OK` on a synthetic fixture, and a non-zero exit for a
  wrong password.
- Git bundle: complete history, 4 refs.

Also verify the running app after copying `.env` and data:

```bash
npm run dev
curl -fsS http://127.0.0.1:3100/api/auth/config
```

Do not run the restored server against production data or credentials unless that is
the explicit intent. The backup is a point-in-time copy.

## Current limitations

- The browser vault was decrypt-verified on 5 November 2026: 2 collections, 2 records, no
  malformed records, `VAULT_VERIFY_OK`. The export has no journal collection, so journal
  entries are not covered by this backup.
- The export covers the browser profile used at backup time, not every browser or
  device that may hold a vault.
- The backup is local to this Mac. Store an encrypted copy on a separate physical
  device or trusted off-device location if recovery must survive loss of this computer.
- Hosted Supabase schema, data and roles are backed up and verified, but no restore into a
  disposable project has been rehearsed yet (tracker task 2.13).
- No offsite backup destination is configured; the encrypted archive must be copied off-device
  manually until a provider is approved.
- Full Gate A is not complete: 2.13 and 2.13b are blocked on user action, and the migration
  rollback runbook (2.12) remains partial.
