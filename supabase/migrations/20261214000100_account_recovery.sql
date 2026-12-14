-- PB&J: account recovery without email, and Sign in with Apple token storage.
--
-- 1. auth_recovery_codes
--    Ten single-use codes per password account. Only an HMAC-SHA-256 of each
--    code is stored; the HMAC key (AUTH_SECRETS_KEY) lives on the app server
--    only, so a copy of this table cannot be checked against guesses offline.
--    A code resets the account password through the app server, which then
--    revokes every session.
--
-- 2. auth_apple_tokens
--    The Sign in with Apple refresh token for an account, sealed with AES-GCM
--    on the app server (key derived from AUTH_SECRETS_KEY). It exists so that
--    account deletion can revoke the token with Apple, as App Review requires
--    (guideline 5.1.1, Apple TN3194). The database never sees the plaintext.
--
-- Both tables are server-only. RLS is enabled with no policy and no grant to
-- anon or authenticated, the same shape as ai_spend_rejections and
-- legacy_credit_imports. Only service_role (the app server) reads or writes
-- them. Both cascade from auth.users, so account deletion removes them.
--
-- The two functions are SECURITY DEFINER because they read auth.users, and are
-- executable by service_role only (migration 14 already strips API roles from
-- future functions by default; the explicit revokes below repeat it so this
-- file is safe on its own).

create table if not exists public.auth_recovery_codes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  code_hash text not null check (code_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  used_at timestamptz
);

comment on table public.auth_recovery_codes is
  'Single-use account recovery codes. code_hash is HMAC-SHA-256 keyed by a server-only secret; the code itself is shown to the account holder once and never stored.';

create index if not exists auth_recovery_codes_user_idx
  on public.auth_recovery_codes (user_id);

create table if not exists public.auth_apple_tokens (
  user_id uuid primary key references auth.users (id) on delete cascade,
  client_id text not null check (length(client_id) between 1 and 200),
  refresh_token_sealed text not null check (length(refresh_token_sealed) between 1 and 4000),
  updated_at timestamptz not null default now()
);

comment on table public.auth_apple_tokens is
  'Sign in with Apple refresh token, sealed by the app server, kept only so account deletion can revoke it with Apple.';

alter table public.auth_recovery_codes enable row level security;
alter table public.auth_apple_tokens enable row level security;

revoke all on public.auth_recovery_codes from public, anon, authenticated;
revoke all on public.auth_apple_tokens from public, anon, authenticated;
grant select, insert, update, delete on public.auth_recovery_codes to service_role;
grant select, insert, update, delete on public.auth_apple_tokens to service_role;

-- Replaces an account's whole set of codes in one transaction. A regenerated
-- set always cancels the previous one, including codes not yet used.
create or replace function public.replace_recovery_codes(p_user_id uuid, p_code_hashes text[])
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_count integer;
begin
  if p_user_id is null or not exists (select 1 from auth.users where id = p_user_id) then
    raise exception 'unknown account' using errcode = '22023';
  end if;
  if coalesce(array_length(p_code_hashes, 1), 0) <> 10 then
    raise exception 'exactly ten recovery codes are required' using errcode = '22023';
  end if;
  if exists (select 1 from unnest(p_code_hashes) as h where h is null or h !~ '^[0-9a-f]{64}$') then
    raise exception 'malformed recovery code hash' using errcode = '22023';
  end if;
  if (select count(distinct h) from unnest(p_code_hashes) as h) <> 10 then
    raise exception 'recovery code hashes must be distinct' using errcode = '22023';
  end if;

  -- Serialise two regenerations for the same account.
  perform pg_advisory_xact_lock(hashtextextended('pbj-recovery:' || p_user_id::text, 0));

  delete from public.auth_recovery_codes where user_id = p_user_id;
  insert into public.auth_recovery_codes (user_id, code_hash)
  select p_user_id, h from unnest(p_code_hashes) as h;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- Marks one unused code as used and returns its account id, or null. The email
-- and the code must both match, so a code is useless without the address it
-- belongs to. Administrator accounts never match: they recover through the
-- administrator MFA recovery procedure, so a code cannot bypass MFA. The update
-- is a single statement, so two concurrent uses of the same code cannot both
-- succeed.
create or replace function public.consume_recovery_code(p_email text, p_code_hash text)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid;
begin
  if p_email is null or p_code_hash is null or p_code_hash !~ '^[0-9a-f]{64}$' then
    return null;
  end if;

  update public.auth_recovery_codes as c
     set used_at = now()
    from auth.users as u
   where u.id = c.user_id
     and lower(u.email) = lower(btrim(p_email))
     and c.code_hash = p_code_hash
     and c.used_at is null
     and not exists (select 1 from public.admin_users as a where a.user_id = u.id)
  returning c.user_id into v_user;

  return v_user;
end;
$$;

revoke all on function public.replace_recovery_codes(uuid, text[]) from public, anon, authenticated;
revoke all on function public.consume_recovery_code(text, text) from public, anon, authenticated;
grant execute on function public.replace_recovery_codes(uuid, text[]) to service_role;
grant execute on function public.consume_recovery_code(text, text) to service_role;
