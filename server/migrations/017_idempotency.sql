-- Phones send changes made offline from a queue, and may send one again when an answer was lost (a timeout after
-- the server had already saved it). Each queued change carries a key; the first answer is kept for 7 days and
-- returned for a repeat, so a check-in, time entry or T&M ticket is never saved twice.
create table if not exists idempotency_keys (
  company_id uuid not null references companies on delete cascade,
  user_id uuid not null,
  key text not null,
  response jsonb,
  created_at timestamptz not null default now(),
  primary key (company_id, user_id, key)
);
create index if not exists idempotency_keys_age on idempotency_keys (created_at);
alter table idempotency_keys enable row level security;
alter table idempotency_keys force row level security;
drop policy if exists company_rows on idempotency_keys;
create policy company_rows on idempotency_keys using (company_id = my_company() or is_system()) with check (company_id = my_company() or is_system());
