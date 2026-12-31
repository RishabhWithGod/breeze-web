-- Who is on the clock right now: the Field App sends each check-in as it happens, and closes it at check-out.
create table if not exists clock_ins (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  member_id uuid not null references members on delete cascade, job_id uuid not null references jobs on delete cascade,
  task_id uuid references tasks on delete set null,
  at timestamptz not null, ended_at timestamptz,
  location jsonb -- {lat,lng,accuracyFt,distanceFt,inside}
);
create index if not exists clock_ins_open on clock_ins (company_id, member_id) where ended_at is null;
create index if not exists clock_ins_recent on clock_ins (company_id, at desc);
alter table clock_ins enable row level security;
alter table clock_ins force row level security;
create policy company_rows on clock_ins using (company_id = my_company() or is_system()) with check (company_id = my_company() or is_system());
