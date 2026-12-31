-- Failures and the records they touched. Phones report the changes the server refused (the phone keeps no copy once
-- the person has seen the message), so the office can check those records by hand. Drawing-reading and accounting-sync
-- failures already live in ai_jobs and sync_outbox; failure_resolved marks any of the three as dealt with.
create table if not exists failure_log (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  member_id uuid references members on delete set null, by text not null default '',
  kind text not null, title text not null, error text not null, records jsonb not null default '[]',
  at timestamptz not null default now(), created_at timestamptz not null default now()
);
create index if not exists failure_log_company on failure_log (company_id, at desc);
create table if not exists failure_resolved (
  company_id uuid not null references companies on delete cascade, ref text not null,
  by text not null, at timestamptz not null default now(), primary key (company_id, ref)
);
alter table failure_log enable row level security;
alter table failure_log force row level security;
drop policy if exists company_rows on failure_log;
create policy company_rows on failure_log using (company_id = my_company() or is_system()) with check (company_id = my_company() or is_system());
alter table failure_resolved enable row level security;
alter table failure_resolved force row level security;
drop policy if exists company_rows on failure_resolved;
create policy company_rows on failure_resolved using (company_id = my_company() or is_system()) with check (company_id = my_company() or is_system());
