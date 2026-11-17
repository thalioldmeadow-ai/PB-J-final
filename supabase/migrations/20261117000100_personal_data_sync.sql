-- PB&J Stage 8.5: encrypted personal-data sync support.
--
-- These tables contain no plaintext personal content and no unwrapped keys.
-- `vault_records.ciphertext` continues to hold AES-256-GCM envelopes; the DEK
-- is wrapped separately below and can only be unwrapped on a device holding the
-- recovery key or explicit encryption passphrase.
--
-- This migration has NOT been applied to a hosted project. Rehearse locally
-- and obtain owner approval before `supabase db push`.

-- ----------------------------------------------------------- wrapped DEKs
create table if not exists public.vault_key_wraps (
  user_id uuid not null references auth.users (id) on delete cascade,
  method text not null check (method in ('recovery', 'passphrase')),
  key_version integer not null check (key_version between 1 and 1000),
  wrapped jsonb not null,
  kdf jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, method, key_version),
  constraint vault_key_wraps_recovery_kdf check (
    (method = 'recovery' and kdf is null) or (method = 'passphrase' and kdf is not null)
  )
);

comment on table public.vault_key_wraps is
  'Envelope-wrapped user data keys. The server cannot unwrap these; no recovery key or passphrase is stored.';

-- --------------------------------------------------------------- devices
create table if not exists public.vault_devices (
  user_id uuid not null references auth.users (id) on delete cascade,
  device_id text not null,
  label text not null default 'This device',
  key_version integer not null check (key_version between 1 and 1000),
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  primary key (user_id, device_id)
);

comment on table public.vault_devices is
  'Enrolled sync devices. Metadata only: no keys, content or IP addresses.';

-- --------------------------------------------------- idempotent push ledger
create table if not exists public.vault_sync_operations (
  user_id uuid not null references auth.users (id) on delete cascade,
  operation_id text not null,
  collection text not null,
  record_id text not null,
  revision integer not null check (revision > 0),
  created_at timestamptz not null default now(),
  primary key (user_id, operation_id)
);

create index if not exists vault_sync_operations_user_created_idx
  on public.vault_sync_operations (user_id, created_at desc);

comment on table public.vault_sync_operations is
  'Bounded idempotency ledger for retried encrypted pushes. Contains routing metadata only.';

-- ------------------------------------------------------------------- RLS
alter table public.vault_key_wraps enable row level security;
alter table public.vault_devices enable row level security;
alter table public.vault_sync_operations enable row level security;

grant select, insert, update, delete on public.vault_key_wraps to authenticated;
grant select, insert, update, delete on public.vault_devices to authenticated;
grant select, insert on public.vault_sync_operations to authenticated;
revoke all on public.vault_key_wraps from anon;
revoke all on public.vault_devices from anon;
revoke all on public.vault_sync_operations from anon;

drop policy if exists vault_key_wraps_select_own on public.vault_key_wraps;
create policy vault_key_wraps_select_own on public.vault_key_wraps
  for select to authenticated using (auth.uid() = user_id);

drop policy if exists vault_key_wraps_insert_own on public.vault_key_wraps;
create policy vault_key_wraps_insert_own on public.vault_key_wraps
  for insert to authenticated with check (auth.uid() = user_id);

drop policy if exists vault_key_wraps_update_own on public.vault_key_wraps;
create policy vault_key_wraps_update_own on public.vault_key_wraps
  for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists vault_key_wraps_delete_own on public.vault_key_wraps;
create policy vault_key_wraps_delete_own on public.vault_key_wraps
  for delete to authenticated using (auth.uid() = user_id);

drop policy if exists vault_devices_select_own on public.vault_devices;
create policy vault_devices_select_own on public.vault_devices
  for select to authenticated using (auth.uid() = user_id);

drop policy if exists vault_devices_insert_own on public.vault_devices;
create policy vault_devices_insert_own on public.vault_devices
  for insert to authenticated with check (auth.uid() = user_id);

drop policy if exists vault_devices_update_own on public.vault_devices;
create policy vault_devices_update_own on public.vault_devices
  for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists vault_devices_delete_own on public.vault_devices;
create policy vault_devices_delete_own on public.vault_devices
  for delete to authenticated using (auth.uid() = user_id);

drop policy if exists vault_sync_operations_select_own on public.vault_sync_operations;
create policy vault_sync_operations_select_own on public.vault_sync_operations
  for select to authenticated using (auth.uid() = user_id);

drop policy if exists vault_sync_operations_insert_own on public.vault_sync_operations;
create policy vault_sync_operations_insert_own on public.vault_sync_operations
  for insert to authenticated with check (auth.uid() = user_id);
