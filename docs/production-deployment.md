# Production hosting and deployment architecture

Status: **Stage 8.3 hardening complete; deployment NOT complete.** No host has been purchased or
created, no deployment was made and no hosted Supabase setting was changed. The provider-independent
work is implemented: `DATA_DIR`, startup storage validation, production fail-closed checks, a health
endpoint, a Render blueprint (`render.yaml`) and this runbook. See §12 for the exact boundary.

- Audit, environment inventory, Supabase readiness and readiness matrix:
  [deployment-readiness-8.2.md](deployment-readiness-8.2.md).
- Beginner deployment steps: [render-deployment-runbook.md](render-deployment-runbook.md).

## 1. What the application actually needs

| Area | Current implementation |
|---|---|
| Frontend | React 19 + Vite. `npm run build` emits `dist/index.html`, `dist/404.html` and hashed assets. Routing is `HashRouter`, so no server-side rewrite rule is required. |
| Backend | Express 4, `server.ts` → bundled to `dist/server.cjs` by esbuild; started with `node dist/server.cjs`. Node 24 verified. |
| API | `/api/auth/*` (registration, login, logout, password, verification callback, export, deletion, sessions), `/api/ai/*` (chat, stream, wallet, credits, usage), `/api/ai/admin/*` (operator dashboard), `/api/billing/*` (RevenueCat webhook and sync). New: `GET /api/health`. |
| Database / auth | Supabase (Postgres + GoTrue + PostgREST) over HTTPS with the anon key for auth calls and the service-role key server-side only. |
| Sessions | Encrypted, `HttpOnly`, `SameSite=Strict` cookie; access/refresh tokens never reach the browser. |
| Revocation store | `<DATA_DIR>/supabase-sessions.json` — a mode-0600 JSON file holding per-session and per-user revocation cutoffs. Read/written through an in-memory cache with atomic rename. |
| Other local state | Legacy fallback files only: `<DATA_DIR>/auth.json`, `ai-credits.json`, `ai-usage.json`, `ai-settings*.json`, `admin-audit.json`; written when Supabase/legacy paths are used. `backups/` is operator-provided. |
| Data directory | One shared resolver in `server/dataDir.ts`. `DATA_DIR` when set, otherwise `<cwd>/data` for development. Production requires an absolute `DATA_DIR`; the directory is created (mode 0700) and write-probed at startup or the process exits. |
| File storage | **No user file uploads.** The journal and most app data currently live only in the browser's encrypted localStorage; the `vault_records` table is designed for ciphertext but the client does not sync to it yet. No Supabase Storage bucket exists. Server backups therefore do **not** cover the journal today. |
| Background jobs | None. No cron, queue or worker; rate limiting is in-memory. |
| External services | Supabase (required); RevenueCat (sandbox, optional); Freebuff/OpenAI/Hugging Face (optional AI); Resend (planned email, not configured). |
| Environment | Server-only: `NODE_ENV`, `PORT`, `APP_ORIGIN`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_AUTH_ENABLED`, `ADMIN_MFA_REQUIRED`, optional AI/RevenueCat keys. Browser-visible: `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_REVENUECAT_WEB_API_KEY` — all public by design. |

Production process constraints that follow from this:

1. **One long-lived Node process** — not a serverless function.
2. **A persistent filesystem** for `data/`, or a migrated revocation store.
3. **No sticky sessions needed**, but horizontal scaling would break the in-memory rate limiter and
   the file revocation store, so the launch target is a single instance.

## 2. Hosting options compared

Prices checked 15 Nov 2026 from the providers' pricing pages.

| | **Render** (recommended) | **Railway** | **Fly.io** | **Vercel/Netlify** |
|---|---|---|---|---|
| Node/Express | Native web service, build + start commands | Native | Docker/Nixpacks, more ops | Serverless only |
| Persistent disk | **Yes**, paid services, $0.25/GB/mo | **Yes**, volumes, $0.15/GB/mo (5 GB on Hobby) | **Yes**, volumes, $0.15/GB/mo | **No** |
| GitHub auto-deploy | Yes, per-branch | Yes | Via CI or `fly deploy` | Yes |
| HTTPS + custom domain | Automatic TLS, custom domains | Automatic TLS, custom domains | Automatic TLS, custom domains (cert fees may apply) | Yes |
| Secrets | Dashboard env vars / secret files | Dashboard variables | `fly secrets` | Yes |
| Logs / monitoring | Log stream, metrics, health checks, alerts (paid tiers) | Logs (3–30 days), metrics | `fly logs`, metrics | Yes |
| Rollback | One-click to a previous deploy | Redeploy previous build | `fly releases rollback` | Instant |
| Scaling | Manual instance count; disk pins one instance | Replicas; volume pins one instance | Machines; volume pins one | Automatic (stateless only) |
| Cost for this app | **$7/mo** (0.5 CPU/512 MB) + $0.25/GB disk ≈ **$7.25–7.50/mo** | Hobby **$5/mo minimum** incl. 5 GB volume; usage-metered above | **~$2.19/mo** (shared-cpu-1x 256 MB) + ~$0.15/GB volume ≈ **~$2.35/mo** | Free–$20/mo but unusable here |
| Maintenance | Lowest | Low | Highest (CLI, machines, volumes) | Lowest but wrong model |

**Why not serverless:** the server keeps an in-memory rate limiter, reads/writes a local revocation
file with atomic rename, holds a long-lived rate-limit window and expects a stable process for
`SameSite=Strict` cookie flows. A serverless deployment would give a read-only filesystem, one
process per request and no shared limiter state — it would require rewriting session revocation
and rate limiting first. Static hosts also cannot run the API at all.

**Why Render over Railway/Fly:** equal fit, but Render's managed web service is the least
operational work for a single-instance app: build/start commands, health check path, automatic TLS,
one-click rollback and a persistent disk on a $7 plan. Railway is a close second and cheaper at low
usage; Fly is cheapest but expects the operator to manage machines and volumes.

**Cloudways/VPS option:** a managed VPS with PM2 and Let's Encrypt also fits and gives full control,
but adds OS patching, process supervision and certificate renewal to the operator's workload. It is
the fallback if PaaS pricing or limits become a problem.

## 3. Persistent storage for the revocation store

The file works because writes are atomic (`writeFile` to a temp path, then `rename`) and the cache
is rebuilt on start. Whether it is *safe* depends on the hosting decision:

| Option | Advantages | Disadvantages | Security implications |
|---|---|---|---|
| **A. Keep the JSON file on a persistent disk** (implemented, recommended for launch) | `DATA_DIR` support is in place; no migration approval; atomic and already tested; fast | Tied to one instance, so no horizontal scaling; disk failure or accidental deletion invalidates outstanding sessions (users must sign in again — accounts are not lost); needs disk snapshots | File mode 0600; contains only session IDs and timestamps, no tokens; a stolen file cannot forge a cookie because cookies are AES-GCM sealed with the service-role-derived key |
| **B. Supabase table for revocations** (recommended before scaling) | Shared across instances and survives host loss; auditable; no local disk needed | Requires a migration and approval; adds a network round-trip to every authenticated request; a Supabase outage must fail closed (reject sessions) or availability suffers | Service-role only, RLS on with no authenticated policy; store only session IDs, user IDs and cutoffs — never tokens |
| **C. Managed volume without snapshots** | Simple | Same single-instance limit plus weaker recovery | Same as A, but with a real data-loss risk |

**Decision for launch:** **A**, on a Render persistent disk mounted at `/var/data` with
`DATA_DIR=/var/data`. Every runtime store (`supabase-sessions.json`, `auth.json`, `ai-credits.json`,
`ai-usage.json`, `ai-settings*.json`, `admin-audit.json`) resolves through the same shared
`server/dataDir.ts`, so no file can accidentally land on the ephemeral deploy filesystem. Move to
**B** before adding a second instance or if the provider cannot guarantee disk durability; do not
migrate without approval.

Startup behaviour:

- Production **requires** an absolute `DATA_DIR` and exits 1 when it is missing or relative.
- A missing directory is created with mode 0700; a write probe confirms the mount is writable.
- A path that is a file, is read-only, or cannot be created exits 1 with the reason. There is **no**
temporary-directory fallback.
- Existing files are never moved, rewritten or deleted by this change; their contents and 0600
permissions are preserved.

## 4a. Single-instance assumptions

The first deployment must run **one** Node instance. This is not a preference; the following state
is process-local or single-filesystem:

| State | Where it lives | What breaks with two instances |
|---|---|---|
| Session revocation | `<DATA_DIR>/supabase-sessions.json` + in-memory cache | Instance B keeps accepting a cookie that instance A revoked, and each instance overwrites the other's file if they share one disk; a disk cannot be attached to two Render instances. |
| Rate limiting | In-memory counters in `server.ts` and the AI/billing routers | Effective limits double (or worse); per-minute windows are no longer global. |
| AI usage ledger | `<DATA_DIR>/ai-usage.json` + cache | Daily/monthly spend totals and budgets diverge; last writer wins. |
| AI credit balances | `<DATA_DIR>/ai-credits.json` + cache | Two processes can both reserve the same balance — a correctness bug, not just a metric skew. |
| AI settings/history | `<DATA_DIR>/ai-settings*.json` + cache | Dashboard changes apply on only one instance. |
| Admin audit fallback | `<DATA_DIR>/admin-audit.json` | Interleaved writes; Supabase mode is unaffected. |
| AI reply cache | In-memory | Only a benign cache miss, but cost telemetry differs. |
| Legacy account/session store | `<DATA_DIR>/auth.json` | Only relevant when Supabase is not configured; production fails closed instead. |

Render's persistent disk attaches to exactly one service instance, and `render.yaml` therefore
requests one instance. Scaling out requires the Supabase revocation migration **and** moving the
counters/ledgers to shared storage; the AI credit store is the hardest of those and should be moved
to Supabase before any scaling. Do not enable multiple instances before that work is approved.

## 4. Recommended architecture

**One Render web service serving both the API and the built frontend.**

```
Browser ──HTTPS──▶ Render web service (Node 24, Express)
                    ├─ static dist/ assets + SPA fallback
                    ├─ /api/auth, /api/ai, /api/billing, /api/health
                    ├─ DATA_DIR on a Render persistent disk (revocation store)
                    └─ outbound HTTPS ─▶ Supabase (Auth, Postgres/PostgREST)
                                       ─▶ RevenueCat / AI providers (optional)
Supabase ──confirmation/reset emails──▶ Resend SMTP (not configured yet)
```

Serving frontend and backend together is correct here: the app relies on same-origin cookies and a
same-origin check, the frontend is static, and the API is small. Splitting them onto two hosts would
force CORS, third-party cookie settings and a second origin in the CSP for no benefit.

**Client-IP path.** The expected inbound path is client → Cloudflare → Render edge/load balancer →
app. On that path Cloudflare sets and overwrites `CF-Connecting-IP`, so it is the primary identity
after `net.isIP` validation. `TRUST_PROXY_HOPS` is only a fallback for a request without that header;
Render appends to `X-Forwarded-For`, so the hop count is a configuration detail, not proof of the
original client. The app never trusts the leftmost XFF entry. `TRUSTED_CLIENT_IP_HEADER` is rejected
at startup unless at least one proxy hop is trusted. Before relying on rate limits on the first live
deploy, run the controlled forged-XFF check in the Render runbook.

`render.yaml` describes the service without creating it:

| Setting | Value |
|---|---|
| Runtime / plan | Node, `starter` (0.5 CPU / 512 MB) |
| Build | `npm ci && npm run build` |
| Start | `npm start` (`node dist/server.cjs`) |
| Health check | `/api/health` |
| Disk | `pbj-data`, mount `/var/data`, 1 GB |
| `DATA_DIR` | `/var/data` (must equal the mount path) |
| `NODE_ENV` | `production` |
| `NODE_VERSION` | `24` |
| `ADMIN_MFA_REQUIRED` | `true` |
| `SUPABASE_AUTH_ENABLED` | `true` |
| `TRUST_PROXY_HOPS` | `1` (fallback when the Cloudflare header is absent; never a wildcard) |
| `TRUSTED_CLIENT_IP_HEADER` | `cf-connecting-ip` (primary identity on the trusted Cloudflare path; validated with `net.isIP`) |
| Server secrets (`sync: false`) | `APP_ORIGIN`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` |
| Public build-time values (`sync: false`) | `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` — required by the admin dashboard and inlined by Vite at build time |
| Instances | exactly **1** (`numInstances: 1`; see §4a) |

`PORT` is injected by Render; do not hardcode it. Add optional AI/RevenueCat variables one at a time
in the dashboard, never as a pasted `.env`.

Production build/start:

```bash
npm ci
npm run build          # vite build + 404 copy + esbuild server bundle
node dist/server.cjs   # "npm start"
```

Verification performed locally (Stage 8.1):

- Production bundle boots only with the host environment: no env or missing Supabase values exit 1;
  no `DATA_DIR`, a relative `DATA_DIR`, a file in place of the directory, or a read-only directory
  each exit 1 with an explicit reason.
- With `DATA_DIR` set: `/api/health` reports `status=ok`, `storageWritable=true`,
  `dataDirConfigured=true`; `/`, a SPA route and `/api/auth/config` return 200.
- CSP, frame denial, nosniff and referrer policy present; HSTS only when the request is HTTPS or
  carries `X-Forwarded-Proto: https`.
- Logout response shows `HttpOnly; SameSite=Strict; Max-Age=0; Secure` on both session cookies.
- A foreign `Origin` gets 403; no CORS headers are ever emitted.
- A pre-seeded revocation file survives restart byte-for-byte with mode 0600.
- `npm run storage:test` 18/18, `npm run auth:test` 33/33, `npm run auth:supabase:test` 74/74,
  `npm run security:test` 58/58; `npm run lint` and `npm run build` pass.

## 5. Domain, DNS and HTTPS

The domain is **not assumed purchased**. Once one exists:

| Record | Purpose |
|---|---|
| `A`/`AAAA` on the apex → provider's apex IPs, or `ALIAS`/`ANAME` if offered | `example.com` |
| `CNAME www → <service>.onrender.com` | `www.example.com`, redirect to apex (or the reverse, chosen once) |
| Provider verification TXT/CNAME (if requested) | domain ownership for managed TLS |

TLS: the provider issues and renews a certificate automatically once DNS points at it. Enable
"force HTTPS" so HTTP redirects to HTTPS at the edge; the app also sends HSTS for HTTPS requests.
Do not submit to the HSTS preload list until the domain, redirects and certificate renewal are
proven.

Supabase: set Site URL to `https://<domain>` and add `https://<domain>/api/auth/callback` to the
redirect allow list. Keep the current localhost entries only if they are needed for development.
`APP_ORIGIN` must equal the served origin exactly (scheme + host, no trailing slash); the repo's
`.env` currently holds `http://127.0.0.1:3100`, which must not be used in production.

Resend: when email is configured, use a dedicated sending subdomain (for example
`mail.example.com`) with its SPF and DKIM records, and a DMARC record on the apex. A subdomain keeps
reputation isolated from the app domain. **No email setting is changed in this task.**

## 6. Security and reliability requirements

- **Secrets:** injected by the host, never committed. Production no longer reads `.env` unless
  `ALLOW_LOCAL_ENV_FILE=true` is explicitly set, so a stray development file cannot supply
  development Supabase credentials to production. Rotate the service-role key and any AI keys
  before launch if they have ever been shared.
- **Fail closed:** a production process with missing Supabase credentials or
  `SUPABASE_AUTH_ENABLED` not `true` exits at startup with a clear message instead of falling back
  to the legacy JSON account store. Verified: exit 1 with no environment; `status=ok` with the
  host-style environment; `ALLOW_LOCAL_ENV_FILE=true` gives a working local smoke test.
- **Admin MFA:** production **refuses to start** unless `ADMIN_MFA_REQUIRED=true`; enrolled
  administrators are held to AAL2, and unenrolled ones are refused while the flag is on.
- **Production origin:** production requires a valid `APP_ORIGIN` (HTTPS, no path/query/credentials;
  loopback HTTP allowed only for a local smoke test).
- **Cookies:** `Secure` requires HTTPS; do not run `NODE_ENV=production` over plain HTTP.
- **Persistent data:** mount the disk; Render takes daily disk snapshots (restore in the dashboard);
  exclude the mount from deploy cleanup; keep Supabase's own backups as the source of truth for
  accounts, credits and usage. Use `PBJ_BACKUP_PASSPHRASE=… npm run backup:data -- --data-dir /var/data`
  to write an encrypted, checksummed copy, then store it offsite manually — a disk snapshot is not an
  offsite backup. A disk-backed service restarts during deploys (no zero-downtime deploys). See
  `docs/backup-restore.md` for restore steps and RPO/RTO.
- **Logs:** the server logs errors but no secrets, tokens or prompts. Provider log retention
  (Render 7 days on paid, Railway 3–30, Fly via CLI) should match incident needs.
- **Error reporting:** none configured. Optional: Sentry/Highlight on the server only, with request
  bodies and cookies scrubbed.
- **Rate limiting:** in-memory, 600 requests/min per client plus per-account/per-admin limits.
  Expected path: client → Cloudflare → Render edge/load balancer → app. On that path,
  `CF-Connecting-IP` is the primary client identity when `TRUSTED_CLIENT_IP_HEADER=cf-connecting-ip`;
  it is validated with `net.isIP`. `TRUST_PROXY_HOPS` is only a fallback for a missing or invalid
  header and is not proof of the original client. The app never trusts the leftmost
  `X-Forwarded-For` entry, so a forged prefix cannot change the client or reset a limit; tested in
  `npm run proxy:test`. Before relying on limits on the first live deploy, send a controlled request
  with a forged prefix and confirm the derived client is the real address. Resets on restart, which
  is acceptable at one instance; a second instance doubles effective limits.
- **Restarts:** revocation cutoffs survive if the disk does; in-memory rate-limit windows and the
  reply cache reset, which is harmless. The process must exit cleanly on SIGTERM (Node/Express does).
- **Database connections:** no pool to manage — Supabase is reached over HTTPS/PostgREST with
  per-request fetch and timeouts. Serverless-style connection exhaustion is not a risk.
- **Deployment rollback:** redeploy the previous build from the provider; the revocation file and
  Supabase data are untouched. Never roll back a database migration with new code still serving.
- **Monitoring:** `GET /api/health` is liveness (always 200, `status` body) and `GET /api/ready` is
  readiness (200/503). Render's health check uses liveness so a transient Supabase outage cannot
  restart-loop the service; alert externally on the health body and on readiness. See
  `docs/monitoring-and-alerting.md`; no monitoring provider is configured yet.
- **Development leakage:** `.env` and `.env.*` are gitignored; `.env.production.example` contains
  placeholders only; no test credentials exist in the repository; `VITE_` variables are public by
  design and contain no service key.

## 7. Deploy checklist

Before the first deploy:

1. Domain chosen; DNS ready; account with the chosen provider created (owner action).
2. `NODE_ENV=production`, `PORT` (provider value), `APP_ORIGIN=https://<domain>` set in the host.
3. Supabase server values set as secrets; `SUPABASE_AUTH_ENABLED=true`;
   `ADMIN_MFA_REQUIRED=true`; public `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` set before the
   first build (the admin dashboard cannot sign in without them).
4. Persistent disk created and mounted at `/var/data`; `DATA_DIR=/var/data`; disk writable and
   free space monitored. The service will refuse to boot without an absolute writable `DATA_DIR`.
5. Build command `npm ci && npm run build`; start command `npm start`; health path `/api/health`.
   One instance only (`numInstances: 1`); no autoscaling.
6. Supabase Site URL and `/api/auth/callback` redirect updated for the domain.
7. HTTPS forced; certificate issued; HSTS observed on the HTTPS response.
8. Deploy, then check: `/api/health` `status=ok`; sign-in page loads; administrator signs in with
   MFA; `accounts:rls` and `admin:endpoints` run against the production origin.
9. Confirm no secret appears in the served bundle or in logs.
10. Record the deploy ID and the previous deploy ID for rollback.

## 8. Rollback

```bash
# Render / Railway: redeploy the previous successful build in the dashboard.
# Fly:
fly releases list
fly releases rollback <version>
```

Then verify `/api/health` is `ok`, sign-in works and administrator access still requires MFA. If a
release included a migration, do not roll back the code alone: follow `docs/migration-rollback.md`.
If the revocation disk is lost, expect every session to be signed out; this is safe and requires
only a fresh sign-in.

## 9. Estimated ongoing cost

| Item | Monthly |
|---|---|
| Render web service (0.5 CPU / 512 MB) | $7.00 |
| Render persistent disk (1 GB) | $0.25 |
| Domain (annual, amortised) | ~$1.00–1.50 |
| Supabase | Existing plan; Pro is $25 if the free tier limits are exceeded |
| Resend | Free tier covers early volume; $20 at scale |
| AI providers | Usage-based; capped by the app's own per-day/month budgets |
| **Baseline without AI/email upgrades** | **~$8.25–8.75/month** |
| Railway alternative | ~$5.00–6.00/month |
| Fly alternative | ~$2.35–3.00/month |

## 10. Known blocker (unchanged)

`mailer_autoconfirm=false` and no SMTP is configured: Supabase cannot send confirmation email, so
`POST /api/auth/register` returns 503 and **no new account can be created**. This is documented in
`docs/security-verification.md` and tracker 3.4/3.6. Auto-confirm is deliberately **not** enabled
and verification is not weakened. Registration stays broken until all of the following are done and
one real signup is verified end to end:

1. Add the domain in Resend and publish the SPF and DKIM records it supplies (a sending subdomain
   such as `mail.example.com` is preferred); add a DMARC record on the apex.
2. Create a Resend API key restricted to sending, and keep it in a password manager — never in git,
   chat, `.env.example` or the repository.
3. Supabase dashboard → Authentication → Emails/SMTP: enable custom SMTP, host `smtp.resend.com`,
   port `465` (TLS) or `587` (STARTTLS), username `resend`, password = the API key, sender
   `no-reply@mail.example.com` (a verified domain), sender name `PB&J`.
4. Authentication → URL configuration: Site URL `https://<domain>`, redirect allow list entry
   `https://<domain>/api/auth/callback`, plus the localhost callback only for development.
5. Replace the confirmation and recovery templates so they use the server's token-hash route, not
   the default `{{ .ConfirmationURL }}`:
   `{{ .SiteURL }}/api/auth/callback?token_hash={{ .TokenHash }}&type=email` for signup and
   `...&type=recovery` for password reset. The route accepts `signup`, `email`, `recovery` and
   `invite`.
6. Keep `mailer_autoconfirm=false`. Do not enable auto-confirm to "make testing easier".
7. Verify: register a real address, receive the email, follow the link, confirm the session, sign
   in, sign out, and run a password reset. Record the result here and in the tracker; do not claim
   verification or reset works from configuration alone.

## 11. Decisions needed from the owner

1. Approve creating the Render service from `render.yaml` and choose the region.
2. Buy the domain and confirm apex vs `www` as the canonical origin (`APP_ORIGIN`).
3. Approve creating the 1 GB persistent disk at `/var/data` (code and blueprint are ready).
4. Configure Resend SMTP and the token-hash templates to unblock registration (§10).
5. Confirm the single-instance launch; moving to a second instance requires the Supabase revocation
   migration and shared credit/usage state, so it is out of scope for launch.
6. Choose an error-reporting service, if any.

## 12. Preparation complete vs deployment complete

| | State |
|---|---|
| **Done (Stage 8.1–8.3)** | `DATA_DIR` support and startup validation; single-instance analysis; Render blueprint (now with `numInstances: 1` and the public `VITE_` Supabase values); production env template; health endpoint with storage/config checks; fail-closed production startup; local build/start, headers, routing, foreign-origin, storage-failure and restart tests; hosted read-only Auth/Storage audit; readiness matrix, security findings and beginner runbook. |
| **Not done — needs approval** | Creating the Render service or disk; buying/configuring the domain; DNS and TLS; changing Supabase settings (Site URL, redirects, SMTP); applying any migration; enabling email; deploying. External monitoring, offsite storage and a live RLS audit also depend on owner access. |
| **Deployment is complete only when** | The service exists and is live on the domain over HTTPS, `/api/health` reports `ok` with `dataDirConfigured=true`, sign-in + MFA work, registration + confirmation + password reset pass end to end, and the persistent disk survives a redeploy with revocation data intact. |
