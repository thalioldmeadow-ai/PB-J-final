# PB&J data inventory

**Audited:** 17 November 2026

**Scope:** every persistent store the application reads or writes, plus the external services needed to
make that data usable again. This is a read-only audit; no hosted data, bucket or setting was changed.

Status legend: **Verified** = a backup and a restore were exercised locally and matched; **Partial** =
a backup exists but restore coverage or the live configuration is not proven; **Missing** = no usable
backup exists; **Unknown** = the provider-side setting could not be read.

## Inventory

| Data category | Storage location | Source of truth | Sensitivity | Backup method | Recovery method | Current status |
|---|---|---|---|---|---|---|
| Account identity: `auth.users`, `auth.identities`, `auth.mfa_factors`, password hashes | Supabase Auth schema | Supabase Auth | Highly sensitive | Provider daily backup on paid plans; encrypted `pg_dump` of `auth` tables; includes bcrypt hashes and identities, excludes sessions/refresh tokens by design | Restore database dump into a new project, or recreate users through the auth admin API (passwords cannot be recovered from a hash) | **Partial** — manual dump verified 5 Nov 2026; hosted restore not performed; plan unconfirmed |
| Profiles, display names, age band, settings JSON | `public.profiles` | Supabase | Confidential | Database backup / `pg_dump` | Restore dump; profile rows cascade from `auth.users` | **Partial** — same database backup |
| Wallets, credit requests, credit transactions, legacy imports | `public.wallets`, `credit_requests`, `credit_transactions`, `legacy_credit_imports` | Supabase for Supabase users; legacy JSON only for pre-migration accounts | Highly sensitive (financial) | Database backup; manual `pg_dump`; restore rehearsal passed locally | Restore dump, then reconcile wallet balances against transactions and subscriptions. Never restore a wallet row alone | **Partial** — local restore rehearsal passed; hosted restore outstanding |
| Subscriptions, billing aliases, RevenueCat events | `public.subscriptions`, `billing_customer_aliases`, `revenuecat_events`; RevenueCat | RevenueCat for entitlement truth; Supabase projection | Confidential | Database backup; RevenueCat retains its own event history | Restore dump, then replay/verify entitlement from RevenueCat; re-link customer aliases if needed | **Partial** |
| AI usage events, daily rollups, spend counters, reservations, rejections | `public.ai_usage_events`, `ai_usage_daily`, `ai_spend_counters`, `ai_spend_reservations`, `ai_spend_rejections` | Supabase | Confidential (usage/cost metadata; no prompts or journal text) | Database backup | Restore dump. Rollups and counters are derived; rebuild from events if they disagree | **Partial** |
| AI settings overrides | `public.ai_settings` (+ local `ai-settings.json`, `ai-settings-history.json`) | Supabase when enabled; local files are a fallback/legacy path | Internal | Database backup + `DATA_DIR` backup | Restore the singleton row or the local files; do not merge both blindly | **Partial** — two representations |
| Administrators | `public.admin_users` | Supabase | Highly sensitive | Database backup | Restore row, or re-provision with `admin:provision` after owner approval | **Partial** |
| Administrator audit log | `public.admin_audit_log` **and** `<DATA_DIR>/admin-audit.json` fallback | Supabase when the RPC succeeds, otherwise the local JSON file | Highly sensitive (security evidence) | Database backup + `DATA_DIR` backup | Restore both and merge by `id`/`requestId`; there is no automatic merge | **Partial** — split-brain possibility |
| Encrypted journal/app vault (`vault_records.ciphertext`) | Supabase table; **the current client does not sync to it** | Browser localStorage is the actual source today | Highly sensitive (ciphertext only on server) | Database backup covers the table if it is ever populated; server cannot read contents | Restore database row; decrypting still needs the user's password | **Missing for current data** — table exists but app sync is not active |
| Journal, tasks, routines, meals, workouts, sleep, mood, cycle, budgeting, AI conversations/memory, passwords, settings | Browser `localStorage` under `serene.vault.v1.<account>.*`, AES-GCM encrypted | The browser profile that created it | Highly sensitive | Manual export of app-owned localStorage (`docs/vault-recovery.md`); no automatic backup | Import the exported keys into the **same origin**, sign in with the account password, run the offline verifier. Losing the password makes the data unrecoverable | **Missing/partial** — manual only, per browser profile; prior export had no journal collection |
| Local account metadata (vault id, salt, password check, PBKDF2 iterations) | Browser `localStorage` `serene.accounts.v1` | Browser | Highly sensitive | Same manual localStorage export | Same import; password still required | **Partial** |
| Session revocations | `<DATA_DIR>/supabase-sessions.json` | Render persistent disk | Internal (no journal content) | `scripts/backup-data-dir.mjs`, Render disk snapshot | Restore file; losing it signs users out but does not lose accounts | **Verified** — backup/restore test |
| Legacy accounts and password hashes | `<DATA_DIR>/auth.json` | Local file, only when Supabase auth is off | Highly sensitive | `DATA_DIR` backup | Restore file only for a legacy-mode deployment; production refuses to start without Supabase auth | **Verified** by backup, legacy-only |
| Legacy credit wallet | `<DATA_DIR>/ai-credits.json` | Local file for pre-migration accounts | Highly sensitive | `DATA_DIR` backup | Restore file; migrate/claim carefully, never merge blindly with Supabase wallets | **Verified** by backup, legacy-only |
| Legacy AI usage | `<DATA_DIR>/ai-usage.json` | Local file; zero requests at audit | Internal | `DATA_DIR` backup | Restore file; it is not a substitute for Supabase usage | **Verified** by backup, legacy-only |
| Application source and deployment config | Git repository/remote, `render.yaml`, migrations | Git | Internal | Git remote + Git bundle + source archive | Clone/restore and run `npm ci`, lint, build | **Verified** (5 Nov 2026 bundle/restore) |
| Secrets: `.env`, Supabase service key, AI/RevenueCat/Resend keys | Local `.env`, Render secrets, provider dashboards | Password manager / provider secret store | Highly sensitive | Encrypted private archive in the historical Gate A backup; never Git | Re-enter from the password manager/provider. A database restore does **not** restore API keys or SMTP settings | **Partial** — owner-held; no formal escrow proof |
| Backup encryption passphrase and journal password | Password manager / user's memory | Owner | Highly sensitive | Must be stored separately from backups | Without it, the corresponding archive or vault is permanently unreadable | **Missing** — no documented escrow/rotation rehearsal |
| Supabase project configuration (Auth URLs, SMTP, JWT secret, API keys, redirect allow-list) | Supabase dashboard | Supabase dashboard | Confidential/highly sensitive | Not included in database backups | Reconfigure manually from `docs/production-deployment.md`; preserve the JWT secret if existing sessions must remain valid | **Missing** — manual runbook only |
| Supabase Storage objects | None — 0 buckets at the 10 Nov 2026 check | N/A | N/A | N/A | N/A | **Not applicable today**; if buckets are added, database backups do not include object bytes |
| External AI provider data / RevenueCat customer data | Provider systems | Provider | Confidential | Provider retention, not PB&J backups | Reconcile from provider dashboards; no PB&J-side copy | **Unknown** — provider-dependent |
| Render logs / audit trails | Render log stream | Render | Internal | Provider retention only (7 days on paid plans) | Not restorable; export before the window if needed | **Not backed up** |

## Duplicate, derived and reconstructable data

- **Two auth planes.** `auth.json` is legacy-only. With `SUPABASE_AUTH_ENABLED=true` production
  refuses to start, so the Supabase identity is authoritative. Do not restore `auth.json` into a
  Supabase deployment.
- **Two credit planes.** Supabase wallets/transactions are authoritative for UUID accounts;
  `ai-credits.json` remains for legacy 40-hex accounts. The guarded importer exists but is not a
  general merge tool.
- **Two audit planes.** Supabase `admin_audit_log` and `admin-audit.json` can both contain entries.
  Restoring one does not restore the other.
- **Derived data.** `ai_usage_daily`, `ai_spend_counters` and wallet balances are derived from
  events/transactions/subscriptions. Restore the base rows first, then reconcile; do not restore
  derived counters independently.
- **Rebuildable data.** `dist/`, `node_modules/`, caches and rate-limit windows are not backed up.
  Rate limits and login throttles reset harmlessly.
- **Browser vault vs `vault_records`.** The server table is designed for ciphertext, but the current
  client keeps the journal in localStorage only. A Supabase backup therefore does **not** currently
  protect journal entries. This is the largest recovery gap. The account export narrows it for the
  user (see Account export below): an unlocked device decrypts the vault into the download, and
  encrypted sync mirrors it once enabled.

## What cannot be recovered from a database backup

- Browser-only vault data (journal, tasks, mood, cycle, budgeting, AI conversations) unless the
  browser localStorage was exported separately.
- Supabase Auth sessions/refresh tokens (users sign in again), SMTP configuration, redirect URLs,
  JWT signing secret, API keys, RevenueCat product configuration and AI provider keys.
- Custom database role passwords (Supabase excludes them from daily backups by design; reset after a
  restore).
- Data deleted by a user, because account deletion deliberately cascades and redacts. A backup taken
  before the deletion is the only possible source; restoring a whole database to recover one account
  is a high-impact operation requiring owner approval.
- Anything older than the retention window.

## Account export

`GET /api/auth/export` (session required) returns what the server holds for the signed-in
account, and the client adds the parts only an unlocked device can read, so one download covers
the account. The document is `format: "pbj-account-export-v1"` with these sections:

| Section | Schema | Contents |
|---|---|---|
| `account`, `profile`, `subscription`, `wallet` | — | Identity, display name, age band, profile settings, plan and credit balance |
| `creditTransactions`, `creditRequests`, `aiUsageEvents`, `aiUsageDaily`, `billingAliases`, `legacyCreditImports` | — | Billing and usage history, paged so a large account is complete |
| `vaultRecords` | — | The encrypted record the server stores: ciphertext only, unreadable from the file alone |
| `localData` | `pbj-local-data-v1` | All 27 browser vault collections decrypted on this device (journal, tasks, routines, challenges, meals, workouts, sleep, activity, passwords, settings, recipes, lists, cycle, mood, transactions, budget, goals, hydration, shopping, health, AI messages/conversations/memory/credits/actions), with per-collection and total counts |
| `preferences` | `pbj-preferences-v1` | Theme/text-size/assistant settings, custom mood labels and custom factors (stored unencrypted by the app) |
| `decryptedPersonalData` | `pbj-synced-records-v1` | Encrypted-sync records decrypted after unlock, with collection and record id |
| `manifest` | `pbj-export-manifest-v1` | `complete`, `warnings` and the section list; `complete` is false when a section was deliberately left out |

A locked device cannot produce `localData`: the section is written as `included: false` with the
reason, the manifest says the export is incomplete, and Settings reports “Downloaded, but
incomplete”. A decryption failure is reported the same way instead of being swallowed.

Deliberately **not** in the export: the local account record (`serene.accounts.v1` salt and
password check), the session record (`serene.session.v1`, sessionStorage), sync data keys and key
wraps, recovery keys, Supabase session cookies and access tokens, the service-role key, password
hashes, and `profiles.legacy_user_id` (an internal link to the old wallet). The user's own password
list (`serene_passwords`) **is** exported, because it is their record.

Not covered: data that only a third party holds (AI provider request history, RevenueCat customer
records, Render logs).

**One-way today.** There is no import or restore feature — no route, no UI and no file reader;
`migrateLocalData` only uploads this browser's vault into encrypted sync. Restoring an export is a
manual operation, and re-importing it would need to re-encrypt records for the destination account
rather than reuse another account's key material, plus duplicate handling for existing ids. That is
a roadmap item, not current behaviour.
