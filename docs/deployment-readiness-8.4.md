# Stage 8.4 — Production data protection and disaster recovery

**Status:** local implementation and rehearsal complete; hosted backup/restore is **not** verified.
No account, bucket, Render service, disk, DNS record, hosted Supabase setting or migration was created
or changed. No backup was uploaded.

## 1. Data architecture summary

PB&J has five independent planes. See `docs/data-inventory.md` for every field.

| Plane | What lives there | Backup today |
|---|---|---|
| Supabase Postgres/Auth | Accounts, profiles, wallets, credits, subscriptions, usage, AI settings, admin users/audit, `vault_records` | Manual encrypted dumps; provider daily backups only if the plan includes them |
| Render `DATA_DIR` | Session revocations, legacy auth/credits/usage, AI settings/history, local admin-audit fallback | `scripts/backup-data-dir.mjs` + Render disk snapshot; no schedule, no offsite copy |
| Browser localStorage | The **actual** encrypted journal and most app data | Manual per-browser export only |
| Source/config | Git, `render.yaml`, migrations, docs | Git remote + historical Git bundle |
| Secrets/external config | Supabase/Render/RevenueCat/AI/Resend keys, SMTP, redirect URLs | Password manager/provider; not in database backups |

### Material findings

1. **Journal data is not in Supabase.** `src/lib/storage.ts` states there is no server copy/sync, and
   no client code writes `vault_records`. The table exists and is covered by database backups, but it
   is empty for current data. Losing the browser profile loses the journal unless the user exported
   localStorage. This is the largest recovery gap and is an architecture decision, not a backup fix.
2. **Supabase plan is unconfirmed.** Without a management token or dashboard access, automatic backup
   coverage cannot be assumed. Treat the project as having **no provider backups** until confirmed.
3. **Two audit and two credit planes exist.** Restoring one does not restore the other; see the
   inventory's duplicate/derived section.
4. **Local file permissions are inconsistent.** `data/ai-usage.json` is mode 0644 while the other
   files are 0600; `backups/pre-migration-12-*.tar.gz.enc` is 0644. The backup script creates 0600,
   but existing files should be tightened by the owner.
5. **No offsite copy exists.** A disk snapshot and a file on the same host are not disaster recovery.

## 2. Supabase backup coverage

Checked against the official [Database Backups](https://supabase.com/docs/guides/platform/backups)
and [pricing](https://supabase.com/pricing) pages on 17 November 2026.

| Question | Answer | Status for this project |
|---|---|---|
| Current plan | Free, Pro, Team or Enterprise | **Unknown** — no management token; docs say “existing plan”. Check Dashboard → Organization → Billing and Database → Backups |
| Automatic backups | Included on Pro/Team/Enterprise; **not on Free** | **Unverified** — assume none until the dashboard shows a backup |
| Frequency | Daily (paid plans) | Plan-dependent |
| Retention | 7 days Pro, 14 Team, up to 30 Enterprise | Plan-dependent |
| PITR | Paid add-on; about $100/$200/$400 per month for 7/14/28 days; requires Small compute; replaces daily backups while enabled | Not enabled/verified |
| What is covered | Postgres database, including `auth.users`, `auth.identities`, `auth.mfa_factors`; schema, functions, triggers, policies | Auth data yes; **not** sessions/refresh tokens |
| Storage objects | **Not included** in database backups | PB&J has 0 buckets, so no current loss |
| Roles/extensions | Roles and schema are in a `pg_dumpall`/dump; daily backups omit custom role passwords. Extensions are platform-managed and may need re-enabling | Manual dump verified 5 Nov 2026 |
| Download/export | Manual `pg_dump` always works; downloadable provider backups depend on the backup process (newer physical backups are not downloadable as a file) | Use manual dumps for portability |
| Recovery requiring upgrade | Automatic backups need Pro ($25/mo); PITR needs the paid add-on | Approval required |

**Safe procedure** (documented in `docs/database-backup-restore.md`): session-pooler `pg_dump`
schema/data for `public` + `auth.users`/`identities`/`mfa_factors`, `pg_dumpall --roles-only`, SHA-256
manifest, encrypt, verify decrypt, restore into a disposable project/local Postgres, then re-apply
platform grants/default privileges and Auth/SMTP/redirect configuration. Do not restore over
production. A database dump does **not** contain Storage bytes, SMTP settings, the JWT secret, API
keys, custom role passwords or Edge Functions.

## 3. Render `DATA_DIR` backup coverage

- Script: `scripts/backup-data-dir.mjs`; restore: `scripts/restore-data-dir.mjs`.
- Encryption: AES-256-GCM, PBKDF2-SHA256 600,000 iterations, random 16-byte salt/12-byte IV/16-byte
  tag; checksum in Node SHA-256 with a relative filename.
- Safety: refuses output inside `DATA_DIR`; removes plaintext and partial outputs on every failure;
  restore verifies checksum first, authenticates, and refuses a non-empty target.
- Coverage: all regular files under `DATA_DIR` except `*.tmp` and `.write-probe-*`.
- Schedule: **not configured.** Recommended daily plus pre-deploy/pre-migration; retention 7 daily,
  4 weekly, 12 monthly; offsite. Render disk snapshots are a second copy but not offsite.
- Automation: the script has no network code and is safe to run from a Render cron job, a separate
  job, or an operator machine. Offsite upload needs credentials and is intentionally not implemented.
- Passphrase: password manager + sealed offline copy; never on the Render disk or in the app env.

## 4. Offsite provider evaluation

Assumptions: `DATA_DIR` compresses to ~100 MB; Supabase dumps ~50 MB; 7 daily + 4 weekly + 12 monthly
≈ 23 copies ≈ **3 GB** total. At 10× that volume, 30 GB.

| Provider | Storage | Egress/recovery | Free allowance | Notes |
|---|---|---|---|---|
| **Cloudflare R2** | $0.015/GB-month | **$0** egress | 10 GB-month + 1M Class A + 10M Class B | S3-compatible; easiest fit; no egress surprise on restore |
| Backblaze B2 | $6.95/TB-month (~$0.007/GB) | Free up to 3× stored, then $0.01/GB | First 10 GB | Cheapest at larger volumes; egress allowance is fine for occasional restores |
| Amazon S3 | $0.023/GB-month (us-east-1) | $0.09/GB after 100 GB/month | Credits for new accounts, not ongoing | Broadest tooling, highest restore cost |

**Recommendation: Cloudflare R2 Standard**, a dedicated private bucket, object versioning/lifecycle
for retention, and a bucket-scoped API token held outside the app. At 3 GB the estimated cost is
**$0.00/month** (inside the 10 GB free tier). At 30 GB it is about **$0.30/month** plus negligible
request charges. R2's zero egress keeps a full restore free.

No account was created and no bucket was configured. This requires owner approval.

## 5. Encryption assessment

| Property | Stage 8.3 | Stage 8.4 |
|---|---|---|
| Confidentiality | AES-256-CBC | AES-256-GCM |
| Tamper detection | Checksum only (an attacker who can alter the archive can also alter the checksum) | GCM authentication tag; wrong key or modified bytes fail |
| KDF | PBKDF2 310,000 | PBKDF2-SHA256 600,000 |
| Salt/IV | OpenSSL random salt | Random 16-byte salt + 12-byte IV per archive |
| Separate-machine decrypt | OpenSSL CLI | `scripts/restore-data-dir.mjs` (Node only) |
| Key loss | Unrecoverable | Unrecoverable; escrow is the only prevention |
| Rotation | None | Manual re-encrypt; no tool yet |

The passphrase is never printed, logged or placed in argv; the GCM key exists only in process memory.
An archive that cannot be decrypted on a different machine is not considered recoverable; the restore
script and test cover that path.

## 6. Restore rehearsal results

Local, disposable data only:

- Create backup → verify SHA-256 → move the pair → verify again → restore to a new directory.
- Restored file content and 0600 mode match; original `DATA_DIR` is untouched.
- Wrong passphrase → `AUTHENTICATION FAILED`; tampered ciphertext → `AUTHENTICATION FAILED`.
- Modified checksum file → `CHECKSUM MISMATCH` before decryption.
- Non-empty target → refused, target unchanged.
- Tar, encryption and checksum failures → non-zero exit, no plaintext staging, no partial output.
- 47/47 checks pass (`npm run backup:test`), including truncated-header and checksum-mismatch cases.

**Supabase:** the 5 November 2026 restore into a disposable local PostgreSQL cluster passed (20/20
tables, 33/33 functions, 9/9 triggers, 14/14 policies, RLS 20/20, 25/25 FKs, no orphans). It was **not
re-run today** and **no restore into a hosted/disposable Supabase project** has happened. A Supabase
restore requires either a disposable project (owner approval/cost) or the local PostgreSQL setup used
by the existing tests.

## 7. Proposed objectives

| Scenario | Proposed RPO | Proposed RTO | Achieved today? |
|---|---|---|---|
| Render service failure | 0 for Supabase; last disk snapshot | 30–60 min | No (not deployed) |
| Render disk loss | 24 h | 1 h | Local restore only |
| Supabase corruption | 24 h (Pro daily); 2 min with PITR | 2–4 h | No hosted restore |
| Accidental account deletion | Last database backup | 1–2 h | No; requires approval |
| Browser vault loss | Last manual export | User-dependent | No; may be permanent |
| Host migration | Last pre-migration backup | 1–3 h | No |

Improving RPO/RTO requires money and/or architecture: Pro daily backups ($25/mo), PITR (~$100/mo for
7 days), a scheduled encrypted `DATA_DIR` export to R2, server-side vault sync (product change), and
quarterly restore drills. Do not advertise these targets as achieved.

## 8. Approvals and blockers

**Needs owner approval:**

1. Confirm the Supabase plan and enable/verify automatic backups, or accept manual dumps only.
2. Optionally upgrade to Pro and/or the PITR add-on.
3. Create an R2 bucket and a bucket-scoped API token; approve the offsite upload job.
4. Decide whether journal/vault data should sync to `vault_records` (the only way server backups can
   cover journals). This is an architecture/privacy decision, not a backup setting.
5. Approve a hosted/disposable Supabase restore drill.
6. Configure Resend SMTP (registration currently 503).

**Blocked until approval:** offsite upload, hosted restore, provider backup verification, PITR,
server-side vault sync.

**No changes made:** no Render service/disk, no bucket/account, no DNS, no hosted Supabase setting or
migration, no production restore, no real user-data modification, no upload.
