# Render deployment runbook (first production deploy)

Beginner-friendly, step-by-step. Every step marked **APPROVAL** changes external infrastructure and
must not be run without the owner's explicit go-ahead. Steps marked **VERIFY** are checks to record.

Read [the audit](deployment-readiness-8.2.md) first. Nothing here has been executed: there is no
Render service, domain or hosted Supabase change yet.

---

## Before you start

You need:

- The repository on GitHub (the branch Render will deploy).
- A Render account/workspace. The Hobby workspace has no monthly fee; the service and disk are
  billable.
- The Supabase project values (Project Settings → API): URL, anon/publishable key, service-role key.
- A domain, if going live on one. Without it, use the temporary `*.onrender.com` URL and set
  `APP_ORIGIN` to that URL for the first smoke test.
- Resend only when you are ready to unblock registration (optional for the first boot).

Never paste a local `.env` into Render, a chat or a commit. Enter each value into Render's
environment UI.

### Approval gates

| Gate | What it authorises |
|---|---|
| A | Creating the Render service and 1 GB disk (starts billing) |
| B | Connecting the custom domain and changing DNS |
| C | Changing Supabase Site URL, redirect allow-list or SMTP |
| D | Enabling live RevenueCat payments |
| E | Applying any database migration |

---

## Step 1 — Confirm the branch is ready (no approval)

```bash
git status
git log -1 --oneline
npm ci
npm run lint
npm run build
```

Expected: clean tree, build succeeds, `dist/index.html`, `dist/404.html` and `dist/server.cjs` exist.
Push the commit you intend to deploy. Do not deploy an uncommitted tree.

**VERIFY:** record the commit hash in the deploy notes.

## Step 2 — Create the Render service from the blueprint — **APPROVAL A**

1. Sign in at <https://dashboard.render.com>.
2. **New +** → **Blueprint**.
3. Connect the GitHub repository. If prompted, install the Render GitHub app for that repository
   only.
4. Select the branch and the repository root (where `render.yaml` lives).
5. Render previews the service `plan-believe-journal`: Node, Starter, build `npm ci && npm run build`,
   start `npm start`, health `/api/health`, disk `pbj-data` at `/var/data`, 1 instance.
6. Confirm and apply.

If the blueprint cannot be used, create a **Web Service** manually with exactly those settings and
add the disk under **Disks**.

**VERIFY:** the service exists, the disk shows 1 GB mounted at `/var/data`, and instances = 1.

## Step 3 — Confirm plan, region and disk

- Plan **Starter** (0.5 CPU / 512 MB) is the minimum with a disk. Bigger is unnecessary at launch.
- Pick the region closest to the Supabase project to reduce latency. The project region is visible
  in the Supabase dashboard; changing the Render region later means recreating the service.
- Disk size **1 GB**. Render takes daily snapshots; restoring is done from the dashboard.
- Do **not** enable autoscaling or a second instance. A disk-backed service cannot run two
  instances, and the app's revocation/credit state is per-process.

**VERIFY:** service settings show Starter, one instance, disk `/var/data` 1 GB.

## Step 4 — Enter environment variables — **APPROVAL A**

Render → service → **Environment**. The blueprint already supplies the static values; fill the
`sync: false` ones.

### Already set by the blueprint

| Key | Value |
|---|---|
| `NODE_ENV` | `production` |
| `NODE_VERSION` | `24` |
| `DATA_DIR` | `/var/data` |
| `ADMIN_MFA_REQUIRED` | `true` (production refuses to boot without it) |
| `SUPABASE_AUTH_ENABLED` | `true` |
| `TRUST_PROXY_HOPS` | `1` (fallback only; not proof of the original client) |
| `TRUSTED_CLIENT_IP_HEADER` | `cf-connecting-ip` (primary identity; requires at least one trusted hop) |

### Enter in Render (required)

| Key | Value source | Secret? |
|---|---|---|
| `APP_ORIGIN` | `https://<your-domain>` or the `https://<service>.onrender.com` URL for the first boot | No |
| `SUPABASE_URL` | Supabase → Project Settings → API | No |
| `SUPABASE_ANON_KEY` | Supabase → Project Settings → API (publishable/anon) | Treat as public |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Project Settings → API (service_role) | **Yes** |
| `VITE_SUPABASE_URL` | Same project URL; inlined at build time | No |
| `VITE_SUPABASE_ANON_KEY` | Same anon key; inlined at build time | Public |

`VITE_` values are baked into the JavaScript at build time. If you change them, trigger a **new
build**, not just a restart. Never create a `VITE_` variable containing the service-role key or any
AI/RevenueCat secret.

### Optional (only if the feature is used)

`FREEBUFF_API_KEY`, `FREEBUFF_MODEL`, `OPENAI_API_KEY`, `HUGGINGFACE_API_KEY`, `HF_MODEL`,
`HF_PROVIDER`, `REVENUECAT_SECRET_KEY`, `REVENUECAT_WEBHOOK_AUTH`, `VITE_REVENUECAT_WEB_API_KEY`.
Keep `REVENUECAT_ENVIRONMENT=SANDBOX` and `REVENUECAT_LIVE_PAYMENTS=false` until billing is approved.

### Never set on Render

`ALLOW_LOCAL_ENV_FILE`, `SUPABASE_DB_URL`, `SUPABASE_DB_PASSWORD`, `SUPABASE_ACCESS_TOKEN`,
`TEST_*`, `AUDIT_BASE_URL`, `VERIFY_BASE_URL`, `PBJ_DB_*`.

**VERIFY:** the six required values are present; the service-role key is not duplicated into any
`VITE_` variable.

## Step 5 — Connect the repository / deploy — **APPROVAL A**

The blueprint already connects the repo. Click **Create Web Service** or **Manual Deploy → Deploy
latest commit**. Auto-deploy is on by default; decide later whether production should deploy only
manually.

**VERIFY:** a deploy starts and shows the commit hash.

## Step 6 — Watch the build logs

Open the deploy's **Logs**. Expected, in order:

1. Clone, `npm ci`.
2. `npm run build`: Vite build, copy `index.html` → `404.html`, esbuild bundle `dist/server.cjs`.
3. Upload and start `node dist/server.cjs`.
4. `Server running on http://localhost:<PORT>` and health checks pass.

Common failures and meaning:

| Log | Cause |
|---|---|
| `Refusing to start: production requires Supabase authentication` | One of the Supabase values is missing or `SUPABASE_AUTH_ENABLED` is not `true`. |
| `Refusing to start: production requires ADMIN_MFA_REQUIRED=true` | The MFA flag is missing or false; set it before deploying. |
| `Refusing to start: production requires APP_ORIGIN` / `APP_ORIGIN must be an https origin` | Set the exact HTTPS origin with no path or query. |
| `Refusing to start: production requires DATA_DIR` | `DATA_DIR` missing or not absolute. |
| `Refusing to start: DATA_DIR at /var/data is not a writable directory` | Disk not mounted at `/var/data`, or mounted after boot. |
| `Cannot find module 'vite'` | `npm ci` skipped dev dependencies (NODE_ENV applied too early). Keep the documented build command. |
| Build succeeds but assets 404 | `dist/` missing from the start directory; check the build log. |

**VERIFY:** build and start both succeed.

## Step 7 — Check health

```bash
curl -s https://<your-domain-or-onrender-url>/api/health
curl -s -o /dev/null -w '%{http_code}\n' https://<your-domain-or-onrender-url>/api/ready
```

Expected:

```json
{"status":"ok","service":"plan-believe-journal","uptimeSeconds":42,
 "checks":{"authConfigured":true,"supabaseReachable":true,"storageWritable":true,"dataDirConfigured":true}}
```

- `status=degraded` means one check failed; the endpoint deliberately still returns 200 so Render
  does not restart-loop. Read the `checks` object. `/api/ready` returns 200 only when auth config,
  Supabase and storage all pass, and 503 otherwise — use it for the external uptime monitor.
- `dataDirConfigured=false` means `DATA_DIR` is not set — wrong for production.
- Render's own health check only sees HTTP 200. Add an external monitor that alerts on
  `status != "ok"`.

**VERIFY:** all four checks true, status `ok`.

## Step 8 — Verify authentication

1. Open `https://<origin>/` — the app loads over HTTPS with no certificate warning.
2. Check response headers: `Strict-Transport-Security`, `Content-Security-Policy`,
   `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`.
3. Sign in with the administrator account. Complete the TOTP prompt if asked.
4. Open the admin dashboard. If it says administrator sign-in is not configured, the build did not
   receive `VITE_SUPABASE_URL`/`VITE_SUPABASE_ANON_KEY`; add them and redeploy.
5. Sign out; confirm the session cookie is cleared.
6. Sign in as an ordinary account and open a journal screen.

Registration is expected to fail with **503** until Resend/SMTP is configured. That is the known
blocker, not a deployment fault. Do not enable auto-confirm.

**VERIFY:** admin MFA sign-in, ordinary sign-in, sign-out all work.

## Step 9 — Test persistent storage

Render → service → **Shell**:

```bash
ls -la /var/data
stat -f '%Sp %N' /var/data /var/data/*.json 2>/dev/null
```

On Linux use `stat -c '%A %n' …`. Expect the directory to exist and any JSON files to be 0600.

Functional check:

1. Sign in as the same user in one browser.
2. Render → **Manual Deploy → Restart service** (or redeploy the same commit).
3. Reload the app. The session should still be valid because the revocation store lives on the disk.
4. Use "sign out everywhere", restart again, and confirm the old session is rejected.
5. Make an encrypted backup of the disk once the service has data:

   ```bash
   PBJ_BACKUP_PASSPHRASE='<from-password-manager>' \
     npm run backup:data -- --data-dir /var/data
   ```

   Copy the `.enc` and `.sha256` files offsite yourself. Never upload plaintext or the passphrase.

Do not delete or hand-edit files on the disk. Do not restore a snapshot over live data.

**VERIFY:** session survives a restart; sign-out-everywhere stays revoked after a restart.

## Step 10 — Verify administrator MFA is mandatory

1. Confirm `ADMIN_MFA_REQUIRED=true` in Render's environment.
2. With an administrator that has no TOTP factor, call an admin endpoint with a password-only
   session. Expect **403** (`mfa_enrollment_required`), not success.
3. Enroll TOTP, then repeat: an AAL1 session must be refused; an AAL2 session succeeds.
4. Confirm a non-admin account is refused even with MFA.

**VERIFY:** password-only admin sessions cannot use admin routes; AAL2 works.

## Step 11 — Domain and Supabase redirects — **APPROVAL B and C**

Only after the service works on its temporary URL:

1. Render → **Settings → Custom Domains** → add the apex and/or `www`.
2. Create the DNS records Render shows (`A`/`ALIAS` for apex, `CNAME` for `www`). Wait for TLS.
3. Set `APP_ORIGIN=https://<final-origin>` and redeploy/restart.
4. Supabase → Authentication → URL configuration: Site URL `https://<final-origin>`; add
   `https://<final-origin>/api/auth/callback` to the redirect allow-list. Keep localhost entries
   only if needed for development.
5. Force HTTPS at Render (or confirm it redirects). Re-check HSTS and cookies on the real domain.

**VERIFY:** HTTPS certificate issued, HTTP redirects, login works on the final origin.

## Step 12 — Email (only when ready) — **APPROVAL C**

Follow `docs/production-deployment.md` §10 exactly: verify a Resend sending domain (SPF/DKIM/DMARC),
create a send-only key, configure Supabase custom SMTP (`smtp.resend.com`, 465/587, user `resend`),
set the token-hash templates, keep `mailer_autoconfirm=false`, then test a real signup and reset.
Until then, registration returns 503 by design.

**VERIFY:** one real confirmation email and one password reset complete end to end. Do not claim
email works from configuration alone.

## Rollback

1. Render → **Deploys** → choose the last known-good deploy → **Redeploy**.
2. Wait for health checks; confirm `/api/health` is `ok`.
3. The disk and Supabase data remain untouched. **Never** roll back code that depends on a schema
   change without following `docs/migration-rollback.md`.
4. If the disk is lost or corrupted, restore the latest Render disk snapshot from the dashboard
   (or the last encrypted `DATA_DIR` copy). Users may need to sign in again; accounts are in
   Supabase.

**VERIFY:** record the failed deploy ID, the rollback deploy ID, time and reason.

## Post-deploy sign-off

- [ ] `/api/health` → `ok`, all checks true, `dataDirConfigured=true`; `/api/ready` → 200.
- [ ] `TRUST_PROXY_HOPS=1` and `TRUSTED_CLIENT_IP_HEADER=cf-connecting-ip`; a request through
      Cloudflare carries a valid client IP. Send one controlled request with a forged
      `X-Forwarded-For` prefix and confirm the derived client is still the real address (check the
      rate-limit key or logs), not the fake prefix or a shared proxy address. If the header is
      absent or invalid, confirm the app falls back to the proxy-derived address rather than the
      leftmost XFF entry.
- [ ] HTTPS, HSTS, CSP, secure cookies observed on the live origin.
- [ ] Admin MFA enforced; ordinary sign-in works.
- [ ] Session survives a restart; sign-out-everywhere persists.
- [ ] No secret in the served bundle, logs or error pages.
- [ ] Registration still returns the documented 503 until email is configured.
- [ ] Backups confirmed (Render daily disk snapshots + Supabase plan/offsite dumps).
- [ ] Deploy IDs and commit hash recorded.
