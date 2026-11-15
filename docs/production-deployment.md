# Production hosting and deployment architecture

Status: **proposed, not implemented.** No host has been purchased, no deployment was made and no
hosted Supabase setting was changed. The app is unchanged apart from a health endpoint, production
env-file isolation and documentation.

## 1. What the application actually needs

| Area | Current implementation |
|---|---|
| Frontend | React 19 + Vite. `npm run build` emits `dist/index.html`, `dist/404.html` and hashed assets. Routing is `HashRouter`, so no server-side rewrite rule is required. |
| Backend | Express 4, `server.ts` → bundled to `dist/server.cjs` by esbuild; started with `node dist/server.cjs`. Node 24 verified. |
| API | `/api/auth/*` (registration, login, logout, password, verification callback, export, deletion, sessions), `/api/ai/*` (chat, stream, wallet, credits, usage), `/api/ai/admin/*` (operator dashboard), `/api/billing/*` (RevenueCat webhook and sync). New: `GET /api/health`. |
| Database / auth | Supabase (Postgres + GoTrue + PostgREST) over HTTPS with the anon key for auth calls and the service-role key server-side only. |
| Sessions | Encrypted, `HttpOnly`, `SameSite=Strict` cookie; access/refresh tokens never reach the browser. |
| Revocation store | `data/supabase-sessions.json` — a mode-0600 JSON file holding per-session and per-user revocation cutoffs. Read/written through an in-memory cache with atomic rename. |
| Other local state | Legacy fallback files only: `data/auth.json`, `data/ai-credits.json`, `data/ai-usage.json`, `data/ai-settings*.json`; written when Supabase/legacy paths are used. `backups/` is operator-provided. |
| File storage | **No user file uploads.** Journal and app data are ciphertext in `vault_records`; the browser keeps its own encrypted copy. No Supabase Storage bucket exists. |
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
| **A. Keep the JSON file on a persistent disk** (current code, recommended for launch) | No code change, no migration approval; atomic and already tested; fast | Tied to one instance, so no horizontal scaling; disk failure or accidental deletion invalidates outstanding sessions (users must sign in again — accounts are not lost); needs disk snapshots | File mode 0600; contains only session IDs and timestamps, no tokens; a stolen file cannot forge a cookie because cookies are AES-GCM sealed with the service-role-derived key |
| **B. Supabase table for revocations** (recommended before scaling) | Shared across instances and survives host loss; auditable; no local disk needed | Requires a migration and approval; adds a network round-trip to every authenticated request; a Supabase outage must fail closed (reject sessions) or availability suffers | Service-role only, RLS on with no authenticated policy; store only session IDs, user IDs and cutoffs — never tokens |
| **C. Managed volume without snapshots** | Simple | Same single-instance limit plus weaker recovery | Same as A, but with a real data-loss risk |

**Recommendation:** launch with **A** on a persistent disk mounted at `/var/data`, and make the path
configurable (`DATA_DIR`) so `data/` never sits inside the deploy directory that a git pull or
redeploy replaces. Move to **B** before adding a second instance, enabling zero-downtime deploys
across instances, or if the provider cannot guarantee disk durability. Neither change is made in
this task.

> Note: the current code resolves `data/` from `process.cwd()`. If the host's working directory is
> replaced on deploy, the revocation file is lost. Either configure the provider so the deploy
> directory itself is stable, or approve a small `DATA_DIR` change before launching.

## 4. Recommended architecture

**One Render web service serving both the API and the built frontend.**

```
Browser ──HTTPS──▶ Render web service (Node 24, Express)
                    ├─ static dist/ assets + SPA fallback
                    ├─ /api/auth, /api/ai, /api/billing, /api/health
                    ├─ data/ on a Render persistent disk (revocation store)
                    └─ outbound HTTPS ─▶ Supabase (Auth, Postgres/PostgREST)
                                       ─▶ RevenueCat / AI providers (optional)
Supabase ──confirmation/reset emails──▶ Resend SMTP (not configured yet)
```

Serving frontend and backend together is correct here: the app relies on same-origin cookies and a
same-origin check, the frontend is static, and the API is small. Splitting them onto two hosts would
force CORS, third-party cookie settings and a second origin in the CSP for no benefit.

Production build/start:

```bash
npm ci
npm run build          # vite build + 404 copy + esbuild server bundle
node dist/server.cjs   # "npm start"
```

Verification already performed locally:

- Production bundle boots on a spare port and answers `/api/auth/config` 200.
- `GET /api/health` reports `{status, checks}` without secrets.
- CSP, frame denial, nosniff, referrer policy present; HSTS sent for HTTPS/forwarded-HTTPS only.
- Cookies: `HttpOnly`, `SameSite=Strict`, `Secure` when `NODE_ENV=production`.
- Same-origin guard rejects foreign `Origin` headers; no CORS headers are ever emitted.
- `npm run build` completes; `npm run lint` passes.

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
- **Cookies:** `Secure` requires HTTPS; do not run `NODE_ENV=production` over plain HTTP.
- **Persistent data:** mount the disk; take snapshots; exclude it from deploy cleanup; keep
  Supabase's own backups/PITR as the source of truth for accounts, credits and usage.
- **Logs:** the server logs errors but no secrets, tokens or prompts. Provider log retention
  (Render 7 days on paid, Railway 3–30, Fly via CLI) should match incident needs.
- **Error reporting:** none configured. Optional: Sentry/Highlight on the server only, with request
  bodies and cookies scrubbed.
- **Rate limiting:** in-memory, 600 requests/min per IP plus per-account/per-admin limits. Resets on
  restart, which is acceptable at one instance; a second instance doubles effective limits.
- **Restarts:** revocation cutoffs survive if the disk does; in-memory rate-limit windows and the
  reply cache reset, which is harmless. The process must exit cleanly on SIGTERM (Node/Express does).
- **Database connections:** no pool to manage — Supabase is reached over HTTPS/PostgREST with
  per-request fetch and timeouts. Serverless-style connection exhaustion is not a risk.
- **Deployment rollback:** redeploy the previous build from the provider; the revocation file and
  Supabase data are untouched. Never roll back a database migration with new code still serving.
- **Monitoring:** point uptime checks at `GET /api/health` and alert when `status != "ok"`. The
  endpoint returns 200 while degraded on purpose, so a brief Supabase outage does not trigger a
  restart loop — alert on the body, not the status code. Provider health checks can also use it.
- **Development leakage:** `.env` and `.env.*` are gitignored; `.env.production.example` contains
  placeholders only; no test credentials exist in the repository; `VITE_` variables are public by
  design and contain no service key.

## 7. Deploy checklist

Before the first deploy:

1. Domain chosen; DNS ready; account with the chosen provider created (owner action).
2. `NODE_ENV=production`, `PORT` (provider value), `APP_ORIGIN=https://<domain>` set in the host.
3. Supabase server values set as secrets; `SUPABASE_AUTH_ENABLED=true`;
   `ADMIN_MFA_REQUIRED=true`.
4. Persistent disk created and mounted; `data/` writable; free space monitored.
5. Build command `npm ci && npm run build`; start command `npm start`; health path `/api/health`.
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
and verification is not weakened. Registration stays broken until Resend SMTP plus the token-hash
templates are configured and one real journey is verified.

## 11. Decisions needed from the owner

1. Approve the host (recommended: Render) and the region.
2. Buy the domain and confirm apex vs `www` as the canonical origin.
3. Approve the persistent-disk approach, or a `DATA_DIR` change, or a migration of revocations to
   Supabase before launch.
4. Configure Resend SMTP and email templates to unblock registration.
5. Decide whether a second instance (and therefore the Supabase revocation store) is needed at
   launch — recommended: no.
6. Choose an error-reporting service, if any.
