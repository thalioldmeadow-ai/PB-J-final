# Stage 8.2 — Production deployment audit and readiness

Status: **Stage 8.3 hardening complete; deployment not started.** No Render service, disk, domain,
DNS record, TLS certificate or hosted Supabase setting was created or changed. Read-only hosted
checks were performed against the existing Supabase project; nothing was written.

The Stage 8.2 findings that required code were fixed in Stage 8.3: proxy/client-IP trust, mandatory
MFA startup, production origin validation, a readiness endpoint, and a tested encrypted `DATA_DIR`
backup script. See §11.

Companion documents: [Render runbook](render-deployment-runbook.md) and
[architecture/operations](production-deployment.md).

## 1. What was inspected

| Area | Source |
|---|---|
| Render blueprint | `render.yaml` |
| Runtime/build | `package.json`, local Node 24.13.0, `npm run build`, `npm start` |
| Startup, headers, health | `server.ts`, `server/env.ts`, `server/dataDir.ts` |
| Auth, sessions, cookies | `server/auth.ts`, `server/supabaseAuth.ts`, `server/security/adminAuth.ts` |
| Rate limiting | `server.ts`, `server/auth.ts`, `server/security/adminRateLimit.ts` |
| Persistent stores | `server/**` data-file call sites, `tests/data-dir.test.ts` |
| Supabase | 12 migrations in `supabase/migrations/`, prior catalog/RLS evidence, live read-only Auth settings and Storage bucket list |
| Hosted backup evidence | `docs/database-backup-restore.md`, `docs/backup-restore.md` |

Read-only live checks (15–16 Nov 2026):

- `GET /auth/v1/settings` → 200; `mailer_autoconfirm=false`; `disable_signup=false`; only the
  `email` provider is enabled.
- `GET /storage/v1/bucket` → 200, **0 buckets**.
- No `SUPABASE_DB_URL`, DB password or management token is present in `.env`, so the live RLS
  catalog and the Supabase backup API could not be queried. This is recorded as a gap, not a pass.

## 2. Render blueprint audit

`render.yaml` is otherwise accurate. Two corrections were made in this stage.

| Field | Finding | Verdict |
|---|---|---|
| `runtime: node`, `plan: starter` | Node web service, $7/mo, 0.5 CPU / 512 MB. Disks require a paid instance. | Correct |
| `NODE_VERSION: "24"` | Supported by Render (env var takes precedence). Local runtime is 24.13.0; Render's current default is 24.22.1. Pinning `24` takes the latest 24.x patch. | Correct |
| `buildCommand` | `npm ci && npm run build`; locally verified. Build needs the `VITE_` Supabase values (below). | Correct |
| `startCommand` | `npm start` → `node dist/server.cjs`; verified locally. | Correct |
| `healthCheckPath` | `/api/health`; returns 200 and a JSON body. | Correct, see health finding |
| Disk | `pbj-data`, `/var/data`, 1 GB; `DATA_DIR=/var/data` matches. | Correct |
| Instance count | Was implicit (default 1). **Added `numInstances: 1`** so scaling cannot be enabled by accident. | **Fixed** |
| Required secrets | `APP_ORIGIN`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` use `sync: false`. | Correct |
| Browser build vars | **`VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` were missing.** The admin dashboard reads them from `src/lib/adminSupabase.ts`; without them the dashboard reports "administrator sign-in is not configured". They are public, not secrets, and must exist at **build** time. | **Fixed** |
| Optional vars | AI and RevenueCat variables are intentionally omitted. `REVENUECAT_ENVIRONMENT` defaults to `SANDBOX` and live payments stay off. | Correct by design |
| `PORT` | Not set in the blueprint; Render injects it and `server.ts` reads `Number(process.env.PORT) || 3000`. | Correct |
| Auto-deploy | Not specified; Render defaults to deploy on commit. Decide whether production should use manual deploys. | Owner decision |
| Region | Not specified (Render default). | Owner decision |

Blueprint consequence worth knowing: **a disk-backed Render service cannot run two instances and
does not get zero-downtime deploys.** A deploy briefly restarts the service. That is acceptable for
one Node process and is part of the single-instance design.

## 3. Production environment inventory

Full names and exposure rules; values are never listed here. Public build-time values are inlined
into JavaScript and must be treated as public.

### 3.1 Required public configuration

| Variable | Where | Notes |
|---|---|---|
| `APP_ORIGIN` | Server | Exact HTTPS origin, no trailing slash. Cookies, callback URL and same-origin checks derive from it. Must be the custom domain, not `onrender.com`, once the domain is live. |
| `VITE_SUPABASE_URL` | Browser (build time) | Public project URL. Rebuild after changing it. |
| `VITE_SUPABASE_ANON_KEY` | Browser (build time) | Public anon/publishable key. Never the service-role key. |
| `DATA_DIR` | Server | `/var/data`; absolute and equal to the disk mount. Not secret, but production refuses to boot without it. |
| `NODE_ENV` | Server | `production`. |
| `PORT` | Server | Injected by Render; do not hardcode. |
| `SUPABASE_AUTH_ENABLED` | Server | `true`; production also refuses to boot when this is not true. |
| `ADMIN_MFA_REQUIRED` | Server | `true` in production. The code default is `false`, so the blueprint value is what makes enrollment mandatory. |

### 3.2 Required private secrets (server only)

| Variable | Notes |
|---|---|
| `SUPABASE_SERVICE_ROLE_KEY` | Bypasses RLS. Never in a `VITE_` variable, bundle, log or repository. |
| `SUPABASE_ANON_KEY` | Public in the Supabase model, but the server copy is only used server-side; keep it out of the bundle except as the explicit `VITE_` value. |

### 3.3 Optional integrations

| Group | Variables |
|---|---|
| AI (Freebuff) | `FREEBUFF_API_KEY`, `FREEBUFF_MODEL`, optional `FREEBUFF_MODELS`, price vars, `FREEBUFF_ENABLED` |
| AI (OpenAI) | `OPENAI_API_KEY`, `OPENAI_ENABLED=true`, `OPENAI_REASONING_EFFORT`, price/limit vars |
| AI (Hugging Face) | `HUGGINGFACE_API_KEY`/`HF_TOKEN`, `HF_MODEL`, `HF_PROVIDER`, price vars |
| AI limits | `AI_ENABLED`, `AI_DEFAULT_MODEL`, `AI_BACKUP_MODEL`, daily/monthly limits, `AI_CACHE_*` |
| Billing | `REVENUECAT_ENVIRONMENT=SANDBOX`, `REVENUECAT_LIVE_PAYMENTS=false`, `VITE_REVENUECAT_WEB_API_KEY`, `REVENUECAT_SECRET_KEY`, `REVENUECAT_WEBHOOK_AUTH`, product IDs |
| Admin tuning | `ADMIN_MUTATION_LIMIT` (default 60/min) |

Keep RevenueCat in sandbox until live payments and webhook secrets are deliberately approved.

### 3.4 Development / operator-only — never on Render

`ALLOW_LOCAL_ENV_FILE`, `SUPABASE_DB_URL`, `SUPABASE_DB_PASSWORD`, `SUPABASE_ACCESS_TOKEN`,
`SUPABASE_TEST_DB_URL`, `TEST_ADMIN_EMAIL`, `TEST_ACCOUNT_A_EMAIL`, `TEST_ACCOUNT_B_EMAIL`,
`AUDIT_BASE_URL`, `VERIFY_BASE_URL`, `PBJ_DB_*`, `PBJ_DUMP_DIR`, `DISABLE_HMR`,
`AI_MONITORING_SOURCE`, `FLOORPLAN_*`, and anything in a test file.

`APP_URL`, `SUPABASE_JWKS_URL`, `SUPABASE_JWT_ISSUER` and `SUPABASE_JWT_AUDIENCE` appear in
`.env.example` but are **not read by the current runtime**; do not set them expecting an effect.

### 3.5 Must never reach the frontend

`SUPABASE_SERVICE_ROLE_KEY`, database URLs/passwords, `SUPABASE_ACCESS_TOKEN`, every AI provider
key, `REVENUECAT_SECRET_KEY`, `REVENUECAT_WEBHOOK_AUTH`, and `ALLOW_LOCAL_ENV_FILE`.

Checks: no `.env` file is tracked (`.gitignore` ignores `.env` and `.env.*`, allowing only
templates); a scan of tracked files found **0** JWT-like literals and **0** `sk_`/`pk_`/`rc_`-style
secret literals.

## 4. Supabase production readiness

| Area | Finding | Status |
|---|---|---|
| Email confirmation | `mailer_autoconfirm=false`; signup enabled; email provider only. | **Blocked** — no SMTP; `/api/auth/register` returns 503 |
| Auth redirects | Production Site URL and `/api/auth/callback` allow-list entry are not configured for a domain yet. | Requires approval + configuration |
| Password reset | Uses the same token-hash callback; currently cannot send email. | Blocked with email |
| Migrations | 12 SQL files; catalog recorded 20 public tables, 33 functions, 9 triggers, 14 RLS policies, RLS enabled on all 20 tables. | Applied already; no new migration needed for launch |
| Live RLS re-audit | Catalog script is read-only but could not connect (no `SUPABASE_DB_URL`/DB password; regional poolers timed out). Last verified evidence: 20 tables / 14 policies / 0 failures, plus 40/40 two-account isolation in Stage 7.3. | **Gap** — re-run before launch with a read-only role |
| Storage | Live bucket list is empty; the app stores ciphertext in `vault_records`, not files. | Ready — no bucket or policy needed |
| Admin access | Admin is a row in `admin_users`; role is never taken from metadata. `ADMIN_MFA_REQUIRED=true` makes enrollment mandatory; AAL2 is enforced whenever a factor exists; unknown factor state fails closed. Admin TOTP is enrolled. | Ready after env is set |
| Account lifecycle | Export, deletion, password change and sign-out-everywhere are server-side with service-role calls; audit references are redacted by trigger. Stage 7.3 verified 40/40 hosted. | Ready |
| Credits / subscriptions | Balances and plans are written only through service-role RPCs; authenticated users have read-own RLS policies only; no client write grants. | Ready |
| Backups | Encrypted `pg_dump`/full exports exist (10 Nov 2026) and a local restore rehearsal passed (5 Nov 2026). Supabase's automatic daily backups apply to Pro/Team/Enterprise only; the project's plan is not confirmed. A restore into a disposable Supabase project is still outstanding (tracker 2.13). | **Gap** — confirm plan/backups and finish the restore drill |

## 5. Persistent storage and backup

All runtime files now resolve through `DATA_DIR`: `supabase-sessions.json`, `auth.json`,
`ai-credits.json`, `ai-usage.json`, `ai-settings.json`, `ai-settings-history.json` and
`admin-audit.json`. Nothing important is written to `/tmp` or the deploy directory.

- Created directories use mode 0700; sensitive files keep 0600 and atomic rename writes.
- Startup creates a missing directory and write-probes it; production requires an absolute path and
  exits on failure. A failed revocation write keeps the in-memory rejection but logs no secret.
- **Render takes daily snapshots of persistent disks**; restore is a dashboard operation, not a
  YAML setting. RPO is up to 24 hours for locally stored revocation/ledger data.
- **Render disk snapshots are not an offsite backup.** Periodically copy `DATA_DIR` (encrypted) to
  storage outside Render. The data is small (JSON, no journal ciphertext).
- **Supabase is the source of truth** for accounts, profiles, wallets, usage and journal ciphertext.
  Confirm the project plan's backup retention; on Free, schedule `pg_dump` yourself. Keep the
  existing encrypted dump process and finish the disposable-project restore drill.
- Restore order after a host loss: create the disk, restore the latest disk snapshot or copy the last
  encrypted `DATA_DIR` export, then start the service. Losing the disk only signs users out; it does
  not lose accounts.

## 6. Single-instance safety

`render.yaml` now pins `numInstances: 1`; a disk-backed service cannot scale horizontally on Render.
State that must move to Supabase before more than one instance is safe:

| State | Why it blocks scaling |
|---|---|
| Session revocation | Two instances disagree and overwrite one file; cookies revoked on one remain valid on the other. |
| AI credit balances | Two processes can reserve the same balance — a correctness/financial bug. Move first. |
| AI usage ledger | Budgets and analytics diverge; last writer wins. |
| AI settings/history | Dashboard changes apply to one instance only. |
| Rate limiting | Per-process counters; limits multiply with instances. |
| Admin audit fallback | Interleaved file writes (Supabase audit mode is unaffected). |
| Legacy account store | Only used when Supabase is not configured; production fails closed instead. |

## 7. Security findings

| Severity | Finding | Evidence | Required action |
|---|---|---|---|
| **High (fixed in 8.3)** | Client IP was taken from `req.ip` but Express `trust proxy` was not configured. Behind Render's proxy this is the proxy address, so the 600/min IP limit and per-IP auth/admin limits can be shared by all users. | `server.ts` limiter, `server/auth.ts` keys | Fixed: numeric proxy trust plus Cloudflare's overwritten `CF-Connecting-IP`; forged XFF cannot change the client. See §11. |
| Medium | `/api/health` returns 200 when `status=degraded`; Render's health check therefore treats a Supabase outage as healthy and keeps routing traffic. | `server.ts` health route | Keep for restart safety, but add external alerting on the JSON body, or add a strict readiness route later. |
| Medium (fixed in 8.3) | Mandatory administrator MFA depended on `ADMIN_MFA_REQUIRED=true`, but the code default is `false` and startup did not require the variable. | `server/security/adminAuth.ts` `adminMfaEnforced()` | Fixed: production refuses to start unless the flag is exactly `true`. |
| Low (fixed in 8.3) | Production startup did not require `APP_ORIGIN`; missing values fell back to the request host. | `server/supabaseAuth.ts` `appOrigin()` | Fixed: production requires a valid HTTPS origin (loopback HTTP only for smoke tests). |
| Medium | No error reporting/monitoring integration; only stdout logs. | `console.error` calls | Add uptime + error alerting before or immediately after launch. |
| Medium | Supabase backup coverage is plan-dependent and unverified. | Live API: no management token; docs show manual dumps only | Confirm plan/backups; schedule dumps and finish restore drill. |
| Low | CSP allow-lists Stripe and RevenueCat hosts that are not all in use. | `server.ts` CSP | Trim after billing scope is final. |
| Low | Rate-limit windows reset on restart; in-memory by design. | `server.ts` | Accept for one instance; move to shared store before scaling. |
| Info | No CORS headers; foreign `Origin` → 403; cookies `HttpOnly; SameSite=Strict; Secure` in production; HSTS on HTTPS only; CSP/nosniff/frame denial/referrer policy present; production fails closed on missing Supabase/DATA_DIR; no tracked secrets. | Local production checks + scans | Maintain; re-verify on the live origin. |

Error handling returns generic JSON (no stack traces) and logs messages only, with no tokens, prompts
or journal content. Public surfaces are `/api/health` (booleans), `/api/auth/config` (configured,
provider, verification flag, session days) and the authenticated API; there is no operator token.

## 8. Readiness checklist

### Ready

- Build and start commands; production bundle verified locally.
- `DATA_DIR` support, validation, permissions and atomic writes.
- Persistent-disk design and Render daily disk snapshots.
- Health endpoint, security headers, secure cookies, same-origin enforcement.
- Fail-closed production startup (Supabase + absolute writable `DATA_DIR` + mandatory admin MFA +
  validated `APP_ORIGIN`).
- Proxy/client-IP trust with Cloudflare's overwritten header; forged XFF cannot change the client.
- Liveness and readiness endpoints; encrypted, checksummed local `DATA_DIR` backup script.
- Single-instance pin in `render.yaml`; disk prevents scaling.
- Admin role/MFA enforcement in code; RLS design and prior hosted evidence; zero storage buckets.
- Secret hygiene: no tracked env files or key literals.

### Ready after configuration

- Render service, disk and secrets (owner creates).
- `APP_ORIGIN` and the custom domain with TLS.
- `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` present at build time.
- Supabase Site URL + callback allow-list for the domain.
- Resend SMTP + token-hash email templates.
- Backup plan confirmation and offsite `DATA_DIR` copies.

### Requires implementation

- External uptime/error alerting (or accept manual monitoring) — plan ready, no provider configured.
- Automated offsite upload of the encrypted `DATA_DIR` backup — requires a provider account/approval.
- Live read-only RLS run (`docs/supabase-rls-audit.md`) — needs a DB URL/read-only role.
- Supabase restore rehearsal into a disposable project.

Resolved in 8.3: proxy/client-IP trust, MFA startup guard, `APP_ORIGIN` validation, readiness endpoint,
encrypted local `DATA_DIR` backup and tests.

### Requires your approval

- Creating the Render service and 1 GB disk (billable).
- Buying/connecting the domain and changing DNS/TLS.
- Any hosted Supabase setting change (Site URL, redirects, SMTP, MFA policy).
- Any migration or data operation.
- Enabling RevenueCat live payments.

### Not ready

- Registration and password reset (503 until SMTP is configured; do not enable auto-confirm).
- Live RLS re-audit (blocked on a read-only DB URL).
- Supabase restore into a disposable project (tracker 2.13).
- Multiple instances (explicitly out of scope).

## 9. Estimated ongoing cost

| Item | Monthly | Source |
|---|---|---|
| Render web service, Starter 0.5 CPU / 512 MB | $7.00 | render.com/pricing (checked 16 Nov 2026) |
| Render persistent disk, 1 GB | $0.25 | render.com/pricing ($0.25/GB/month) |
| Outbound bandwidth | $0 within 5 GB Hobby allowance, then $0.15/GB | render.com/pricing |
| Domain | ~$1–1.50 amortised ($10–18/year) | Registrar-dependent |
| Supabase | Existing plan; Pro is $25/mo if the project is upgraded | supabase.com/pricing |
| Resend | Free tier for early volume; paid plan if exceeded | resend.com/pricing |
| AI providers | Usage-based, bounded by the app's budgets | Provider pricing |
| **Baseline before email/AI upgrades** | **≈ $8.25–8.75/month** | |

## 10. Exact actions before deployment

1. Approve creating the Render service and disk; choose the region.
2. Approve and buy/connect the domain; decide apex vs `www`; set `APP_ORIGIN`.
3. Add the missing `VITE_` Supabase values in Render before the first build (now in the blueprint).
4. Configure Supabase Site URL and the `/api/auth/callback` redirect for the domain.
5. Configure Resend SMTP and token-hash templates; keep `mailer_autoconfirm=false`; verify one real
   signup and one reset end to end.
6. Run the controlled forged-XFF check on the first deploy; add uptime/error alerting.
7. Confirm Supabase backup retention; schedule offsite dumps; finish the disposable restore drill.
8. Re-run the read-only RLS catalog with a `SUPABASE_DB_URL` or read-only role.
9. Deploy, then run the post-deploy checks in the [Render runbook](render-deployment-runbook.md).

## 11. Stage 8.3 remediation

| Finding | Fix | Test |
|---|---|---|
| Proxy IP / shared rate limits | `TRUSTED_CLIENT_IP_HEADER=cf-connecting-ip` (validated with `net.isIP`) as the primary identity on the Cloudflare → Render path, with numeric `TRUST_PROXY_HOPS` as a fallback. Production rejects the header when hops are zero. Every `req.ip` consumer calls `clientIp()`. | `npm run proxy:test` 29/29: forged XFF prefix cannot change the client, different clients keep separate budgets, direct/zero-trust ignores XFF, invalid header falls back, 2-hop misconfiguration is covered. `npm run config:test` rejects header + zero hops. |
| MFA could be optional | `productionConfigErrors()` fails startup unless `ADMIN_MFA_REQUIRED=true`; `APP_ORIGIN` and proxy settings are validated too. | `npm run config:test` 25/25; production binary exits 1 on missing/false MFA and missing/invalid origin. |
| No readiness signal | Added `/api/ready` (200/503) with boolean checks; `/api/health` remains liveness (always 200). | `npm run health:test` 13/13; live production smoke: ready 200 with Supabase, 503 when unreachable, health stays 200. |
| No encrypted `DATA_DIR` backup tool | `scripts/backup-data-dir.mjs` with AES-256-CBC/PBKDF2, Node SHA-256, relative checksums, 0600, recursive-output refusal, and plaintext/partial-output cleanup on every failure. | `npm run backup:test` 34/34 on disposable data: decrypt, extract, checksum relocation/tamper, permissions, no passphrase output, and tar/openssl/checksum failure cleanup. |
| No monitoring plan / RLS rerun path | `docs/monitoring-and-alerting.md`; `docs/supabase-rls-audit.md` with read-only SQL and required access. | Documentation reviewed; live external monitoring and RLS run remain approval/provider-dependent. |

Remaining risks after 8.3:

- Render's topology can change (for example an extra CDN); re-verify that `CF-Connecting-IP` is present
  and overwritten after the first deploy. If Render stops fronting with Cloudflare, unset the header
  and use a verified hop count or explicit trusted proxy ranges. The fallback never trusts the
  leftmost `X-Forwarded-For` entry, because a client can forge that prefix; with no trustworthy
  identity, rate limits fall back to the proxy-derived address rather than pretending otherwise.
- Rate limiting is still per-process; one instance only.
- No external monitoring or error reporting is configured.
- Supabase backups and the live RLS audit are not verified (see §4).
- Email confirmation/reset remain blocked until Resend SMTP is configured.

## 12. Checks run for this audit

- Live Auth settings and Storage bucket list (read-only; no credentials printed).
- Secret scan of tracked files: 0 JWT-like and 0 secret-prefix literals.
- Retry of the read-only RLS catalog: blocked — no DB URL/password available; no write attempted.
- Local build/start, headers, cookies, storage and restart checks are recorded in
  `docs/production-deployment.md` §4 and the Stage 8.1 tracker rows.
