-- Rollback for device revocation. Revocation state is metadata only, so
-- dropping it cannot lose personal records, key wraps or devices; every
-- device simply returns to being an ordinary enrolled device.
drop index if exists public.vault_devices_user_active_idx;
alter table public.vault_devices drop column if exists revoked_at;
