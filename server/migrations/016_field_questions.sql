-- Field questions (RFIs): a question raised from the field about a job, usually about a drawing, answered by the
-- office. Kept with the job so the answer is part of the job's record.
create table if not exists field_questions (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  number text not null, job_id uuid not null references jobs on delete cascade,
  task_id uuid references tasks on delete set null, document_id uuid, document_name text not null default '',
  page int, asked_by_id uuid not null references members, question text not null,
  blocking boolean not null default false, need_by date, photos jsonb not null default '[]',
  status text not null default 'Open' check (status in ('Open','Answered','Closed')),
  answer text not null default '', answered_by text not null default '', answered_at timestamptz,
  created_at timestamptz not null default now(), history jsonb not null default '[]'
);
create index if not exists field_questions_job on field_questions (company_id, job_id);
alter table field_questions enable row level security;
alter table field_questions force row level security;
drop policy if exists company_rows on field_questions;
create policy company_rows on field_questions using (company_id = my_company() or is_system()) with check (company_id = my_company() or is_system());
