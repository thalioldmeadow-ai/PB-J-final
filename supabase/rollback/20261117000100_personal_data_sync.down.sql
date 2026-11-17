-- Rollback for 20261117000100_personal_data_sync.sql.
-- Drops only Stage 8.5 support tables. `vault_records` and its ciphertext are
-- not modified by the up migration and are intentionally left in place.
--
-- Data in these tables (wrapped keys, device labels, idempotency ledger) is
-- lost; export it first if a rollback must preserve it.

drop table if exists public.vault_sync_operations;
drop table if exists public.vault_devices;
drop table if exists public.vault_key_wraps;
