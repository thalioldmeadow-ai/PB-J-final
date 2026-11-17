# PB&J disaster recovery plan

**Status:** prepared, not rehearsed for the hosted scenarios. Only the local `DATA_DIR` backup/restore
and a disposable PostgreSQL restore have been exercised. Nothing here has been run against production.

Read `docs/data-inventory.md` first: PB&J has five independent data planes, and restoring one does not
restore the others.

## Recovery order

1. **Stop new writes.** If the application is still serving, put it in maintenance mode or stop the
   service so recovery is not racing live writes.
2. **Preserve evidence.** Export the current logs and, if the disk is readable, copy the current
   `DATA_DIR` aside before restoring anything.
3. **Restore the smallest asset that failed** — not the whole system by default.
4. **Validate before reopening traffic.** Use `/api/health`, `/api/ready`, a real sign-in journey and
   SQL row/foreign-key checks.
5. **Record** what was restored, the archive/checksum, the time and the resulting data-loss window.

Never restore over the live Supabase project or live `DATA_DIR` without explicit owner approval.

## Credentials and access needed

| Asset | Access | Where the credential lives |
|---|---|---|
| Supabase database dump/restore | Session-pooler `SUPABASE_DB_PASSWORD` or a read-only backup role | Password manager; `.env` locally only |
| Supabase project settings/Auth | Supabase dashboard owner | Owner's account, MFA |
| Render service/disk | Render dashboard owner | Owner's account, MFA |
| Offsite object storage | Bucket-scoped write/read key | Password manager; separate from the app |
| `DATA_DIR` backup | `PBJ_BACKUP_PASSPHRASE` | Password manager + sealed offline copy |
| Browser vault | User's account/journal password | User only; not recoverable by the operator |
| RevenueCat / AI providers / Resend | Provider dashboards | Owner's password manager |
| Domain/DNS/TLS | Registrar and host | Owner |

## Scenario A — Render service failure

**Examples:** the service is deleted, the build will not start, a bad deploy breaks the app, or the
service is misconfigured.

**Detection:** Render deploy failure, failed health check, 5xx/timeout from the public URL, or an
alert on `/api/health` body / `/api/ready`.

**Containment:** roll back to the previous deploy if the failure followed a deploy. Do not delete the
disk or the service while investigating.

**Recovery:**

1. If the service still exists, redeploy the last known-good commit (`be75954` or later) from the
   Render dashboard.
2. If it must be recreated, apply `render.yaml`: Node 24, `numInstances: 1`, 1 GB disk at
   `/var/data`, start `npm start`, health `/api/health`.
3. Re-enter environment values from the password manager. Required: `NODE_ENV=production`,
   `DATA_DIR=/var/data`, `SUPABASE_URL`, anon key, service-role key, `SUPABASE_AUTH_ENABLED=true`,
   `ADMIN_MFA_REQUIRED=true`, `APP_ORIGIN`, `TRUST_PROXY_HOPS=1`,
   `TRUSTED_CLIENT_IP_HEADER=cf-connecting-ip`, `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`.
4. Reattach or recreate the disk. If the disk is gone, follow Scenario B.
5. Point DNS/the custom domain at the new service and verify TLS.

**Validation:** `/api/health` is `ok`, `/api/ready` is 200, the SPA loads, sign-in works, an
administrator reaches AAL2, and no secret appears in logs or the bundle.

**Expected downtime:** 30–60 minutes with a working disk and prepared config. **Data-loss risk:**
none for Supabase; whatever was written to a lost disk since its last snapshot (Scenario B).

## Scenario B — Render disk loss

**Detection:** service starts but sessions/credits/settings are missing, `storageWritable=false`,
disk errors in logs, or the disk is detached/deleted.

**Containment:** stop the service so it cannot create a fresh empty state that masks what was lost.
Preserve any readable copy of the old disk.

**Recovery:**

1. Restore the latest Render disk snapshot into a new disk mounted at `/var/data` if available.
2. Otherwise use the newest offsite `pbj-data-*.tar.gz.enc` **and** its `.sha256`.
3. Restore into an empty disposable directory first:
   `PBJ_BACKUP_PASSPHRASE=… node scripts/restore-data-dir.mjs --archive … --target /tmp/pbj-restore`.
4. Review the files, then copy them into the new `/var/data` with ownership/mode `0600` and the
   service stopped. Do not copy plaintext JSON anywhere else.
5. Start the service and verify revocations, AI settings and the admin audit file.

**Validation:** `/api/ready` 200, a user can sign in, an existing session revocation still applies,
AI settings load, and `admin-audit.json` parses.

**Expected downtime:** 30–60 minutes. **Data-loss risk:** everything written to the disk since the
last snapshot/export: revocations (users may need to sign in), AI settings history, local audit
entries and legacy wallet state. Supabase accounts, wallets and journal ciphertext are unaffected.

## Scenario C — Supabase database corruption or loss

**Detection:** auth/database 5xx, `/api/ready` 503, constraint or data-integrity errors, missing rows
reported by users, or a bad migration.

**Containment:** stop the app or disable writes. Do not run `db reset`, `db push`, or a migration that
“fixes” data in place. Preserve the current dump and logs.

**Recovery:**

1. Prefer Supabase's own restore into a **new** project (Dashboard → Database → Backups), or restore
   the latest encrypted `pg_dump` set into a disposable project/local Postgres first.
2. Restore schema, then data, then auth tables, then roles. Re-apply platform-level `anon`/
   `authenticated` grants and default privileges: the dump does not carry them.
3. Reconfigure Auth Site URL, redirect allow-list, SMTP, JWT secret and API keys. Custom role
   passwords are not in daily backups and must be reset.
4. If the project is new, update `SUPABASE_URL`, keys and `VITE_` values in Render and rebuild (Vite
   inlines them at build time).
5. Validate the application against the restored project with the RLS catalog and two-account checks.

**Validation:** 20 public tables, 14 policies, 33 functions, 9 triggers; zero orphan rows; one test
user can sign in; wallet/credit reconciliation; `/api/ready` 200. Use the queries in
`docs/database-backup-restore.md` and `docs/supabase-rls-audit.md`.

**Expected downtime:** 2–4 hours for a new project; 1–2 hours for an in-place restore. **Data-loss
risk:** everything after the chosen backup (up to 24 h on Pro daily; longer on Free/manual backups).
Storage objects are **not** in database backups (PB&J has none today). Auth sessions are lost; users
sign in again.

## Scenario D — Accidental account deletion

**Detection:** user report, `account.deleted` audit tombstone, or a missing profile/wallet.

**Containment:** do not let the user keep using the account; do not delete further rows. Confirm
whether the deletion came from self-service, an administrator, or a cascade.

**Recovery:**

1. The deletion cascades profiles, wallets, subscriptions, credits, usage, billing aliases and
   `vault_records`; the audit trigger redacts identifiers but retains evidence. There is no soft-delete
   or recycle bin.
2. Restore the latest database backup into a **disposable** project and locate the user's rows there.
   Do not restore the production database wholesale for one account.
3. Recreate the Auth user (new password/reset), then reinsert the profile, wallet/transactions,
   subscription and vault rows with foreign keys intact. Reconcile the wallet from its transaction
   history, not just the balance. RevenueCat linkage may need re-linking.
4. The browser vault is a separate copy. If the user still has the browser profile and password, the
   ciphertext can be recovered; if the browser data is gone, the journal is not in the server backup
   unless sync was active.

**Validation:** the user can sign in, sees the expected data, wallet reconciles, and audit evidence is
preserved. **Downtime:** none for other users. **Data-loss risk:** anything written after the backup,
plus any browser-only data not exported. **This is a high-impact operation and needs owner approval.**

## Scenario E — Encryption key or password loss

| Lost item | Consequence | Recovery |
|---|---|---|
| `DATA_DIR` backup passphrase | All archives encrypted with it are permanently unreadable | None. Start a new backup chain. A sealed offline copy in a separate location is the only prevention |
| Journal/account password | Browser vault and any `vault_records` ciphertext are unreadable | None by design. The operator cannot bypass it. The user may still have a signed-in browser session; export the vault before it locks if possible |
| Supabase JWT secret | Existing sessions invalid; API tokens fail | Rotate in the dashboard and redeploy; users sign in again. Does not affect stored data |
| Supabase service-role key | App cannot write; possible exposure if leaked | Rotate in the dashboard, update Render, redeploy, review logs/audit |
| Backup passphrase *and* journal password | Both disk state and journal are lost | Only a previously exported plaintext or an old unlocked browser profile can help |

**Prevention:** store the backup passphrase in a password manager **and** a sealed offline copy in a
different physical location; never beside the archive. The journal password is the user's
responsibility; provide an export reminder. Test decryption on a different machine.

## Scenario F — Hosting provider migration

**Detection:** planned move, provider outage, cost change or feature limit.

**Containment:** freeze writes and announce a maintenance window. Do not run two writable app
instances against the same disk or different databases.

**Recovery:**

1. Provision the new host with Node 24, a persistent volume at `/var/data`, the same build command,
   one instance and a health check.
2. Copy the source at a known commit (`git clone` or the Git bundle), then `npm ci && npm run build`.
3. Restore the latest Supabase dump into the existing project (no move needed) or a new project; set
   auth redirect URLs and SMTP.
4. Restore `DATA_DIR` from the newest encrypted archive into the new volume.
5. Recreate all environment variables and `VITE_` build-time values; rebuild after changing them.
6. Reconfigure RevenueCat webhook URL, AI provider keys and Resend.
7. Lower DNS TTL before cutover, switch DNS, verify TLS, then decommission the old host after the
   rollback window.

**Validation:** the full post-deploy checklist in `docs/render-deployment-runbook.md`, plus one real
sign-in, one journal unlock, one AI request and one billing sandbox event.

**Expected downtime:** 1–3 hours with prepared data. **Data-loss risk:** writes after the migration
backup; browser vault depends on the user's own export.

## Detection and first response summary

| Signal | First action |
|---|---|
| `/api/ready` 503, `/api/health` degraded | Check Supabase status/dashboard, then logs; do not restart-loop |
| 5xx spike after deploy | Roll back the deploy; keep the disk |
| Disk errors / missing local state | Stop writes; restore disk snapshot or offsite archive |
| Database constraint/integrity errors | Stop writes; preserve dump/logs; restore to a disposable project |
| User reports vanished account/data | Check audit tombstone; do not delete more; restore to disposable and extract |
| Lost passphrase | Confirm no escrow copy; declare affected archives unrecoverable; start new chain |

## Proposed objectives

| Scenario | RPO | RTO |
|---|---|---|
| Render service failure | 0 (Supabase) / last disk snapshot | 30–60 min |
| Render disk loss | 24 h proposed (currently: last manual export) | 1 h |
| Supabase corruption | 24 h proposed (Pro daily); ~2 min only with PITR | 2–4 h |
| Accidental account deletion | Last database backup | 1–2 h, owner approval |
| Hosting migration | Last pre-migration backup | 1–3 h |
| Browser vault loss | Last user export | User-dependent; may be permanent |

These targets are **not demonstrated** for the hosted environment. Rehearse each before claiming them.
