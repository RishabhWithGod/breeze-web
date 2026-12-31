-- Days split across jobs: how each check-in opened and closed, why someone left, and where they said they were going.
alter table clock_ins add column if not exists source text not null default 'Manual' check (source in ('Manual','Auto','Office'));
alter table clock_ins add column if not exists end_source text check (end_source in ('Manual','Auto','Office'));
alter table clock_ins add column if not exists reason text;
alter table clock_ins add column if not exists end_reason text;
alter table clock_ins add column if not exists next_job_id uuid references jobs on delete set null;

-- What managers are told about the crew: switches between jobs, automatic check-outs, check-ins off the schedule.
create table if not exists crew_alerts (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  member_id uuid not null references members on delete cascade, job_id uuid not null references jobs on delete cascade,
  from_job_id uuid references jobs on delete set null,
  kind text not null check (kind in ('Switched job','Left site','Arrived','Unscheduled')),
  text text not null, reason text, at timestamptz not null default now()
);
create index if not exists crew_alerts_recent on crew_alerts (company_id, at desc);
alter table crew_alerts enable row level security;
alter table crew_alerts force row level security;
create policy company_rows on crew_alerts using (company_id = my_company() or is_system()) with check (company_id = my_company() or is_system());

-- Phones that get a push notification for crew alerts (the Admin app on a manager's phone).
create table if not exists push_tokens (
  token text not null, company_id uuid not null references companies on delete cascade,
  member_id uuid not null references members on delete cascade, platform text not null default '', updated_at timestamptz not null default now(),
  primary key (company_id, token)
);
alter table push_tokens enable row level security;
alter table push_tokens force row level security;
create policy company_rows on push_tokens using (company_id = my_company() or is_system()) with check (company_id = my_company() or is_system());
