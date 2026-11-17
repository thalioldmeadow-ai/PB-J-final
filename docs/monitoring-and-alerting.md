# Monitoring and alerting plan

Status: **plan only.** No monitoring account, webhook, SMS or paid service was configured. Provider
setup requires the owner's approval.

## Liveness vs readiness

| Endpoint | Purpose | Behaviour | Use |
|---|---|---|---|
| `GET /api/health` | Liveness | Always HTTP 200 while the process is up. `status` is `ok` or `degraded`. | Render health check; restart policy. Never use the status code for alerting. |
| `GET /api/ready` | Readiness | HTTP 200 when auth config, Supabase reachability and disk writability all pass; HTTP 503 otherwise. | External uptime monitor / load balancer. |

Neither endpoint returns a URL, key, token, path or user value. Ready omits `dataDirConfigured`;
liveness includes it for deployment verification. Render keeps `/api/health` so a transient Supabase
outage cannot cause an uncontrolled restart loop.

## Signals and initial thresholds

Thresholds are starting points for a single-instance app; tune after a week of normal traffic.

| Signal | Source | Alert when | Notes |
|---|---|---|---|
| Availability | External HTTPS probe `/api/health` | `status != "ok"` for 2 consecutive checks, 1 minute apart | Alert on the body, not the 200 status. |
| Readiness | External HTTPS probe `/api/ready` | 503 for 5 minutes | Distinguishes "process up" from "cannot serve". |
| Startup failure | Render deploy notifications + build/start logs | Any failed deploy | Look for `Refusing to start:` lines. Do not include env values in tickets. |
| Supabase connectivity | `/api/ready`, `/api/health` checks, auth 5xx rate | 503/degraded for 5 minutes, or `/api/auth/*` 5xx > 5 in 5 minutes | Supabase status page can confirm an upstream incident. |
| Authentication failures | Server log `Auth request failed: <message>` and HTTP 5xx rate on `/api/auth/*` | > 10 unexpected 5xx in 5 minutes | Individual 401/429 are normal; do not alert on them. |
| AI provider failures | `AI request failed: <message>`; admin dashboard error counters | > 10 in 5 minutes or error rate > 10% | Provider error messages only; no prompts or keys. |
| Credit processing failures | No dedicated counter yet; admin wallet/transaction view and AI errors | Any unexplained balance mismatch or repeated 5xx on credit routes | Adding a content-free counter is a future improvement. |
| Unexpected server errors | Render logs / HTTP 5xx rate | > 5 in 5 minutes or > 1% of requests | Express returns generic JSON; no stack traces to clients. |
| Disk capacity / writes | `/api/health` `storageWritable`, Render disk usage, backup freshness | `storageWritable=false`, disk > 80%, or no successful backup in 26 hours | Disk failure signs users out but does not lose accounts. |
| Email delivery | Supabase Auth logs (once SMTP is configured) | Confirmation failures > 5 in 15 minutes | Requires Supabase dashboard access, not an app secret. |

## Logging rules

Reviewed existing server logging: messages such as `Auth request failed:`, `AI request failed:` and
`RevenueCat request failed:` log the error message only. No passwords, cookies, bearer tokens,
service-role keys, API keys, prompts, journal text or request bodies are logged.

Rules for any future log line:

- Never log `Authorization`, `Cookie`, `Set-Cookie`, `CF-Connecting-IP` raw values, query strings that
  may contain tokens, request bodies, email addresses or user ids.
- Prefer counts and status codes: `{ route, method, status, durationMs, requestId }`.
- `requestId` must be generated server-side, not echoed from an untrusted header.
- Keep health/readiness responses boolean-only.
- Do not add a client-side analytics or session-replay tool without a privacy review.

## Alert delivery (provider-dependent — approval required)

Minimum viable set:

1. **Render notifications** for failed deploys and service restarts, delivered to the owner's email
   (built into Render; enabling requires the account owner).
2. **One external uptime monitor** with two HTTPS checks (`/api/health` body and `/api/ready`),
   alerting by email. Any provider works (for example Better Stack, UptimeRobot or Render's own
   checks); creating an account or paid plan requires approval.
3. Optional: an error tracker (Sentry or similar) on the server only, with cookies/body scrubbing
   disabled and PII off. This is a new external dependency and is **not** configured.

No webhook, SMS, pager or third-party account was created in this stage. Without an external probe,
the only monitoring is Render's own health check plus manual log review.

## Operating procedure

1. Alert on `/api/ready` first; confirm whether `/api/health` is still 200.
2. If only Supabase is unreachable, check the Supabase status page; do not redeploy or restart.
3. If the process is down, read the deploy/start logs for `Refusing to start:` and fix the named
   configuration (never paste secret values into tickets).
4. If `storageWritable=false`, check the Render disk mount and capacity before restarting.
5. If disk data is lost, follow `docs/backup-restore.md`; users may need to sign in again.
6. Record the incident start, detection source, mitigation and follow-up in the tracker.
