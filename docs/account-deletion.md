# Account deletion and the append-only administrator audit log

**Status:** fixed at the schema level in `supabase/migrations/20261110000200_audit_log_account_deletion.sql`,
verified on disposable local accounts (27/27 checks), and **applied to the hosted database on
10 Nov 2026**. Hosted verification: a disposable account referenced by a real audit row was
deleted. All disposable fixtures were then removed through the same cascade: the two
`pbj.*.mutation.*` accounts on 10 Nov 2026 (9→7) and the three `pbj.audit.*` plus two
`pbj.trigger.*` accounts on 14 Nov 2026 (7→2), each after exact-identity, non-administrator and
profile checks. Audit evidence was preserved, every reference field redacted, and eight
`account.deleted` tombstones were written. Only the two real accounts remain. See
`docs/security-verification.md`.

## The blocker

`admin_audit_log.admin_user_id` and `admin_audit_log.target_user_id` reference
`public.profiles(id)` with `ON DELETE SET NULL`, and `admin_audit_log_append_only` rejected
every `UPDATE` and `DELETE`. Deleting an account therefore failed:

```
profiles row deleted -> FK performs UPDATE admin_audit_log SET admin_user_id/target_user_id = NULL
                     -> prevent_admin_audit_mutation() raises admin_audit_log_is_append_only
                     -> GoTrue returns "Database error deleting user"
```

Confirmed on the hosted project on 10 November 2026: the two `credits.adjust` audit rows are
the only references, and both point at the two `pbj.*.mutation.*@example.com` fixtures.

## The fix

Two coordinated changes, both inside the migration.

### 1. A precise append-only rule

`prevent_admin_audit_mutation()` still rejects every `DELETE`. For `UPDATE` it now compares
the row with and without the four account-reference columns
(`admin_user_id`, `target_user_id`, `actor_id`, `target_user_ref`):

- every other column — and any column added by a future migration — must be byte-identical
  (`to_jsonb(new) - <refs>` must equal `to_jsonb(old) - <refs>`), so actions, metadata,
  timestamps, success flags and error codes cannot be edited;
- a reference may only move from a value to `NULL`. It can never be re-pointed at another
  account or repopulated, so attribution cannot be forged or reattached;
- `DELETE` is still always rejected, and the redaction is the only mutation the table accepts.

### 2. Automatic, complete redaction on profile deletion

`profiles_redact_audit_references` is a `BEFORE DELETE` trigger on `public.profiles` that runs
`public.redact_account_audit_references()` (SECURITY DEFINER, `search_path` pinned). It:

- clears each reference column only when it points at the profile being deleted, so deleting
  an actor does not erase the target of their actions (this was caught by the test):
  `admin_user_id`, `target_user_id`, `actor_id` (text snapshot), `target_user_ref` (text
  snapshot, used by the credit RPCs);
- writes one `account.deleted` row with `actor_type = 'system'`, `actor_id =
  'account_deletion'` and `metadata = {"audit_rows_redacted": n}`. The tombstone deliberately
  contains no account identifier: the log shows that a deletion happened and how much was
  redacted, without retaining the identity that was deleted.

Because the trigger runs inside the delete, it covers every path: the GoTrue admin API
(`auth.admin.deleteUser`), a cascade from `auth.users`, and a direct profile delete by the
table owner. No application code change and no ordering requirement. Rows the foreign keys
have already nulled are no-ops.

## What a deletion removes

| Data | Path | Result |
|---|---|---|
| `auth.users`, `auth.identities`, `auth.sessions`, `auth.refresh_tokens` | GoTrue | deleted |
| `profiles` | FK `on delete cascade` | deleted |
| `wallets`, `subscriptions`, `credit_requests`, `credit_transactions` | cascade | deleted |
| `ai_usage_events`, `ai_usage_daily`, `ai_spend_reservations`, `vault_records` | cascade | deleted |
| `billing_customer_aliases`, `legacy_credit_imports` | cascade | deleted |
| `admin_users` (actor and `created_by`) | cascade / `set null` | deleted / nulled |
| `revenuecat_events.matched_user_id`, `ai_settings.updated_by` | `set null` | nulled |
| `admin_audit_log` references | trigger + `set null` | redacted, row retained |
| `admin_audit_log` evidence (action, metadata, timestamps, success, request id) | — | retained |

`vault_records` rows cascade if the table is populated. However, the current client keeps the journal
in browser localStorage only and does not sync it to `vault_records`; deleting the server account does
not delete that browser copy. The browser's "delete account" path removes its local vault separately.
The server never holds plaintext journal content.

## Running the test

```bash
npm run accounts:deletion:test
```

It replays every migration into embedded PostgreSQL, creates three disposable accounts,
writes two real audit rows through `record_admin_audit`, deletes the referenced accounts the
way GoTrue does, and asserts:

- deletion succeeds; profiles, wallets and `admin_users` rows are gone;
- no table in `public` keeps any reference to either account (17 column probes);
- the audit rows survive with evidence byte-identical and all four references redacted;
- one `account.deleted` system row exists per deletion, identifying nobody;
- an unrelated audit row keeps its own target;
- the service role still cannot change an action, metadata or timestamp, cannot repopulate or
  re-point a reference, cannot delete a row and cannot truncate the table;
- an authenticated user can neither read, insert, update, delete nor call the redaction
  function;
- repeating the deletion is harmless; the log grew only by the tombstones.

Result on 10 November 2026: **27 passed, 0 failed**.

The rest of the database suite also passes with the migration in the chain: foundation 28/28,
security/admin 30/30 + 58/58, phase 5 22/22, admin Supabase 19/19, admin credit 43/43.

## Deleting an account after approval

Nothing in the app exposes self-service deletion yet (tracker 3.13); the database side is now
ready. A deletion is one GoTrue call with the service role, e.g.:

```ts
await admin.auth.admin.deleteUser(userId);
```

Then verify:

```sql
select count(*) from public.profiles where id = '<deleted-uuid>';            -- 0
select count(*) from public.admin_audit_log
 where admin_user_id = '<deleted-uuid>' or target_user_id = '<deleted-uuid>'; -- 0
select action, actor_type, metadata from public.admin_audit_log
 where action = 'account.deleted' order by created_at desc limit 1;          -- tombstone
select count(*) from public.admin_audit_log;                                 -- unchanged + tombstones
```

The two hosted fixtures (`pbj.admin.mutation.mwb6fw44@example.com`,
`pbj.mutation.mwb6fw44@example.com`) are the first candidates. Deleting them is a **hosted
data change** and needs explicit approval; the expected result is 1 profile/wallet/
subscription fewer each, 2 redacted audit rows, and 2 tombstones.

## Residual risks

- **Redaction is irreversible.** Deleted account identifiers cannot be restored, including by
  the down migration. That is the intent, but it means a mistaken profile deletion is not
  recoverable from the audit log; restore the verified backup instead.
- **`service_role` and the table owner can redact a live account's references.** They already
  perform deletions and hold `UPDATE`; they cannot alter evidence, re-point a reference or
  delete a row. Keep the service-role key server-only.
- **The tombstone does not name the account.** Proving *which* account was deleted relies on
  GoTrue's own logs at deletion time, by design.
- **New tables that reference `profiles`** need their own `on delete cascade`/`set null`
  decision; they are not covered by this trigger.
- **`audit_rows_redacted` counts rows touched**, not columns; a row whose actor and target are
  both deleted is redacted twice across the two deletions and counted once per deletion.
- Until the migration is applied to the hosted project, account deletion remains blocked
  there. Do not treat the local result as a hosted fix.

## Rollback

`supabase/rollback/20261110000200_audit_log_account_deletion.down.sql` drops the trigger and
function and restores the absolute append-only rule. It does **not** undo redactions already
performed, and it re-blocks deletion for any account still referenced by the log. Rehearsed on
a disposable cluster: schema fingerprint returns to `6fe02824…`, rows unchanged (7), app builds
and serves HTTP 200, down file repeatable, migration re-applies over its own rollback.
Evidence: `backups/rollback-rehearsal-m11/rollback-rehearsal-local.txt`.
