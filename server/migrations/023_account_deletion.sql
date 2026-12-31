-- Self-service "delete my account" (soft delete, 30-day recovery window). Apple App Review requires every app that
-- supports account creation to offer in-app account deletion. The users row stays until the purge job removes it,
-- which is also what keeps the email reserved (emailAvailable/register already just check for a users row).
alter table users add column if not exists deleted_at timestamptz;
alter table users add column if not exists delete_after date;
-- Set only when a sole Owner deletes themselves: the whole company workspace is scheduled too, same 30-day window.
-- pre_delete_sub_status remembers the subscription status so signing back in can restore it exactly (instead of
-- just guessing 'active'), and is cleared again on restore.
alter table companies add column if not exists deleted_at timestamptz;
alter table companies add column if not exists delete_after date;
alter table companies add column if not exists pre_delete_sub_status text;

create index if not exists users_delete_after_idx on users (delete_after) where delete_after is not null;
create index if not exists companies_delete_after_idx on companies (delete_after) where delete_after is not null;
