-- Document management: folders and files per company, project or job, every upload kept as a version, and
-- expiring share links. Files live in the drawings bucket under <company>/documents/; rows keep only the key.
-- Removing a project or job keeps its documents (they move to company level) so no file is lost by accident.
create table if not exists doc_folders (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  project_id uuid references projects on delete set null, job_id uuid references jobs on delete set null,
  parent_id uuid references doc_folders on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 120),
  created_by text not null default '', created_at timestamptz not null default now()
);
create index if not exists doc_folders_scope on doc_folders (company_id, project_id, job_id, parent_id);

create table if not exists documents (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  project_id uuid references projects on delete set null, job_id uuid references jobs on delete set null,
  folder_id uuid references doc_folders on delete restrict,
  name text not null check (length(btrim(name)) between 1 and 200),
  visibility text not null default 'everyone' check (visibility in ('everyone','office')),
  current_version int not null default 1,
  created_by text not null default '', created_at timestamptz not null default now(),
  updated_by text not null default '', updated_at timestamptz not null default now()
);
create index if not exists documents_scope on documents (company_id, project_id, job_id, folder_id);

create table if not exists document_versions (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  document_id uuid not null references documents on delete cascade, version int not null,
  storage_key text not null, file_name text not null, content_type text not null, size_bytes bigint not null default 0,
  note text not null default '', uploaded_by text not null default '', uploaded_at timestamptz not null default now(),
  unique (document_id, version)
);

create table if not exists document_shares (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  document_id uuid not null references documents on delete cascade,
  created_by text not null default '', created_at timestamptz not null default now(),
  expires_at timestamptz not null, revoked_at timestamptz,
  open_count int not null default 0, last_opened_at timestamptz
);
create index if not exists document_shares_doc on document_shares (document_id);

do $$
declare t text;
begin
  foreach t in array array['doc_folders','documents','document_versions','document_shares'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('drop policy if exists company_rows on %I', t);
    execute format('create policy company_rows on %I using (company_id = my_company() or is_system()) with check (company_id = my_company() or is_system())', t);
  end loop;
end $$;
