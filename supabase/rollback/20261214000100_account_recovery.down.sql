-- Rollback for account recovery codes and Apple token storage.
--
-- Dropping these tables removes every saved recovery code and every sealed
-- Apple refresh token. Accounts, profiles, wallets and journal records are not
-- touched. After rollback, recovery codes stop working (people use the email
-- reset instead) and account deletion can no longer revoke Apple tokens.
drop function if exists public.consume_recovery_code(text, text);
drop function if exists public.replace_recovery_codes(uuid, text[]);
drop table if exists public.auth_apple_tokens;
drop table if exists public.auth_recovery_codes;
