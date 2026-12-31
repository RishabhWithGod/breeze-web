-- Drawings issued to the field: the office picks a document version or a takeoff's drawing and issues it to the crew
-- on a job. A newer issue of the same drawing supersedes the old one. The file is fixed at issue time (storage_key),
-- so the crew keeps seeing exactly what was approved even if the document gets a newer version later.
create table if not exists field_plans (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  job_id uuid not null references jobs on delete cascade,
  source text not null check (source in ('document','takeoff')),
  document_id uuid, document_version int, takeoff_id uuid,
  storage_key text not null, file_name text not null default '', content_type text not null default 'application/pdf',
  title text not null, revision text not null default '', note text not null default '',
  status text not null default 'Current' check (status in ('Current','Superseded','Withdrawn')),
  issued_by text not null default '', issued_at timestamptz not null default now(), superseded_by uuid,
  reviews jsonb not null default '[]', notes jsonb not null default '[]', history jsonb not null default '[]'
);
create index if not exists field_plans_job on field_plans (company_id, job_id);
alter table field_plans enable row level security;
alter table field_plans force row level security;
drop policy if exists company_rows on field_plans;
create policy company_rows on field_plans using (company_id = my_company() or is_system()) with check (company_id = my_company() or is_system());
