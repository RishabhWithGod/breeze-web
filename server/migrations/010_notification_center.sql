-- The notification center: what each person has read in the activity feed, and which kinds of updates they want.
-- Everything at or before read_through is read, plus the activity ids in read_ids (read one at a time since).
create table notification_state (
  member_id uuid primary key references members on delete cascade,
  company_id uuid not null references companies on delete cascade,
  read_through timestamptz,
  read_ids text[] not null default '{}',
  prefs jsonb not null default '{}',
  updated_at timestamptz not null default now()
);
alter table notification_state enable row level security;
alter table notification_state force row level security;
create policy company_rows on notification_state using (company_id = my_company() or is_system()) with check (company_id = my_company() or is_system());
