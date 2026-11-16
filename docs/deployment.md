# Deployment

**Production hosting plan:** see `docs/production-deployment.md` for the provider comparison, the
recommended single-service Render architecture, persistent-disk/revocation analysis, DNS and TLS
plan, environment template, checklist and rollback. The Stage 8.2 audit is in
`docs/deployment-readiness-8.2.md`, and the step-by-step first deploy is in
`docs/render-deployment-runbook.md`. Nothing there has been purchased or deployed.

Production controls already in place: `GET /api/health` reports booleans only (auth configuration,
Supabase reachability, data-directory writability) for the host or an uptime monitor; a production
process no longer reads `.env` unless `ALLOW_LOCAL_ENV_FILE=true` is set; and production requires an
absolute, writable `DATA_DIR` (Render: `/var/data`) and refuses to start otherwise. Every persistent
store resolves through `server/dataDir.ts`; development keeps the historical `<project>/data`
default. `render.yaml` describes the intended Render service without creating it. Run
`npm run storage:test` for the data-directory and restart-persistence checks.

## The static-hosting problem

`npm run build` produces Vite assets, but the application also needs the Express process in
`server.ts`. Authentication, AI proxying, billing, security headers, rate limiting and the
server-side Supabase clients live there. GitHub Pages can serve only static files, so a
`gh-pages` deployment silently removes those routes.

The previous `.github/workflows/deploy.yml` built `dist/` and pushed it to a `gh-pages`
branch. That workflow has been removed because it could publish a broken, misleading app
without the API. No production deployment was performed as part of this change.

## Required runtime

- A Node-capable host. Node 24 is the verified local runtime; Node 20 is not the project’s
  CI baseline.
- `npm ci` using the committed `package-lock.json`.
- `npm run build` followed by `npm start` (`node dist/server.cjs`).
- A persistent filesystem for the files the legacy paths still use: `data/`, `backups/` and
  the Supabase session-revocation file. Do not run these paths on an ephemeral filesystem.
- HTTPS termination in front of the app. Production cookies are `Secure` when
  `NODE_ENV=production`.
- A health check against `/api/auth/config` or another non-mutating endpoint.

The default server port is `3000`; set `PORT` explicitly if the host requires a different
port. Bind to `0.0.0.0` only behind the host’s proxy.

## Required external configuration

Set these in the host’s secret manager, not in a committed file:

```text
NODE_ENV=production
APP_ORIGIN=https://your-app.example
SUPABASE_URL=https://PROJECT_REF.supabase.co
SUPABASE_ANON_KEY=...
SUPABASE_SERVICE_ROLE_KEY=...
SUPABASE_AUTH_ENABLED=true
```

Keep `SUPABASE_SERVICE_ROLE_KEY` server-only. Never put it in a `VITE_` variable, the
browser bundle, a log or a support message. Add the Supabase callback URL:

```text
<APP_ORIGIN>/api/auth/callback
```

to Authentication → URL Configuration, and configure the token-hash email templates
described in `docs/authentication.md`.

AI and billing credentials are optional for the local-first experience but must be added
through the host’s secret store if those features are enabled. The app intentionally keeps
the legacy JSON fallback available; that is not a replacement for a durable production
database or a verified Supabase cut-over.

## Network and security implications

- The server must be reachable over HTTPS; do not expose a development `tsx server.ts`
  process directly to the internet.
- Do not enable permissive CORS. Mutations rely on same-origin checks.
- Keep the server’s rate limits, security headers and CSP active at the Node process. A CDN
  or static host does not provide them automatically.
- Back up the persistent `data/` and `backups/` directories separately from the deployment
  artifact. The application backup runbook is `docs/backup-restore.md`.
- A static preview is acceptable only as a frontend mock; label it as such and never point
  it at real credentials or user data.

## GitHub repository settings still required externally

The workflow file is gone and the external cleanup is done. Verified on 5 November 2026:

1. GitHub Pages is disabled — the Pages API returns 404 and the repository reports
   `has_pages = false`, so no Pages site is configured. (The old `*.github.io` URL could not
   be fetched from the operator's network; that request failed at the connection level, so the
   API state, not the URL, is the evidence.)
2. The remote `gh-pages` branch is deleted — `git ls-remote --heads origin` lists `main` only.
3. No repository secret exists for a static deployment; configure the Node host’s secrets
   separately.

Evidence: `s6-pages-verification.txt` in the Gate A backup directory. Do not re-enable Pages:
the application needs a Node/Express host. If a static host is ever proposed, treat it as a
new decision rather than a re-enable of this one.

## Verification

The deployment change is verified locally by:

```bash
test ! -e .github/workflows/deploy.yml
npm run lint
npm run build
```

The production deployment itself remains blocked on choosing a Node host and supplying its
secrets, DNS, TLS and Supabase callback settings.

## Hosting audit (15 Nov 2026)

| Item | Finding |
|---|---|
| Frontend hosting | Vite build in `dist/` (5 asset files plus `index.html`/`404.html`); no static host is configured, and a static host alone cannot run the API. |
| Backend hosting | `dist/server.cjs` (Express, ~375 KB) started with `node dist/server.cjs`; verified locally on an alternate port. No host, container definition, process manager or PaaS manifest exists in the repository. |
| Supabase connection | Hosted project reachable over HTTPS; server-only service-role use; `SUPABASE_URL`, anon key and service key are read from the environment. |
| Environment variables | Server: `NODE_ENV`, `PORT`, `APP_ORIGIN`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_AUTH_ENABLED`, `ADMIN_MFA_REQUIRED` (optional), AI provider keys if enabled. Browser-visible: `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_REVENUECAT_WEB_API_KEY` — all public by design. No `VITE_` secret holds a service key. |
| Secret management | `.env` is git-ignored; production must use the host's secret store. `RESEND_API_KEY` is absent because email is not configured. |
| Build and deploy | `npm ci` → `npm run build` → `npm start`; no CI workflow, no deployment pipeline, no artifact published. |
| Required production URLs | Public origin in `APP_ORIGIN`; that origin plus `/api/auth/callback` in Supabase's redirect allow list; Site URL set to the same origin. `APP_ORIGIN` must match the port the process actually binds (`PORT`), or verification and reset links point at the wrong host. |
| Security headers | CSP, frame denial, `nosniff`, referrer and permissions policies verified from the production bundle. HSTS is now emitted for HTTPS requests (`max-age=31536000; includeSubDomains`) and deliberately not over plain HTTP. |
| Missing configuration | Hosting provider, DNS, TLS certificate, persistent filesystem for `data/` (revocation store), secret injection, SMTP/Resend, and an uptime/health check against `/api/auth/config`. |
