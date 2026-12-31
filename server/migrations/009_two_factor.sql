-- Two-step sign-in: an authenticator app (TOTP) or a code by email, plus one-time backup codes.
alter table users
  add column two_factor_method text check (two_factor_method in ('totp', 'email')),
  add column two_factor_enabled_at timestamptz,
  add column totp_secret text,          -- encrypted (lib/crypto encrypt)
  add column totp_pending_secret text,  -- encrypted, while the person is scanning the QR code
  add column totp_last_step bigint;     -- last accepted 30-second step, so a code can't be used twice

create table two_factor_backup_codes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users on delete cascade,
  code_hash text not null, used_at timestamptz
);
create index on two_factor_backup_codes (user_id);

-- A password that checked out and is waiting for its second step ('login'), or an email code sent while turning
-- email codes on ('enroll'). id is the sha256 of the token handed to the browser.
create table two_factor_challenges (
  id text primary key,
  user_id uuid not null references users on delete cascade,
  purpose text not null check (purpose in ('login', 'enroll')),
  email_code_hash text, email_sent_at timestamptz,
  attempts int not null default 0,
  expires_at timestamptz not null, created_at timestamptz not null default now()
);
create index on two_factor_challenges (user_id);
