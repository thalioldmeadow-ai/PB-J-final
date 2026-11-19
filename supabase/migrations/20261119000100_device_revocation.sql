-- PB&J Stage 8.6: device revocation for encrypted sync.
--
-- Revoking a device must outlive that device's own keyring publish: the sync
-- client re-registers on every unlock, so deleting a `vault_devices` row only
-- hides it until the device writes itself back. A persisted `revoked_at` makes
-- the app server able to refuse pull, push and re-enrolment for that device id.
--
-- This is metadata only, like the rest of the table. It grants no new
-- privilege: `authenticated` already has owner-scoped SELECT/INSERT/UPDATE on
-- its own rows, and row level security is unchanged.

alter table public.vault_devices
  add column if not exists revoked_at timestamptz;

comment on column public.vault_devices.revoked_at is
  'Set when the account holder revokes this device. A revoked device cannot pull, push or enrol again; the app server enforces this on every sync request.';

-- The device list shows active devices first, newest first.
create index if not exists vault_devices_user_active_idx
  on public.vault_devices (user_id, last_seen_at desc)
  where revoked_at is null;
