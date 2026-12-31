-- Breeze.Ai database schema (PostgreSQL 15+). Mirrors src/api/types.ts.
-- Nested lists that are always read with their parent (estimate lines, pay app lines, PO lines, history) are jsonb;
-- anything queried across jobs gets its own table. Every business row belongs to a company, and forced row-level
-- security keeps companies apart: the API sets `app.company_id` at the start of each request's transaction.

create extension if not exists "pgcrypto";

create or replace function my_company() returns uuid language sql stable as $$
  select nullif(current_setting('app.company_id', true), '')::uuid
$$;
-- Background jobs that work across companies (integration sync, nightly sweeps) set app.system = 'on' in their own
-- transaction. Request handlers never do.
create or replace function is_system() returns boolean language sql stable as $$
  select coalesce(current_setting('app.system', true), '') = 'on'
$$;

create table companies (
  id uuid primary key default gen_random_uuid(),
  name text not null, phone text not null default '', email text not null default '', address text not null default '',
  city text not null default '', state text not null default '', zip text not null default '', license_no text not null default '',
  default_labor_rate numeric(10,2) not null default 50, default_markup_pct numeric(6,2) not null default 25, default_tax_pct numeric(6,3) not null default 0,
  -- Breeze subscription (card payments are recorded here; a payment provider takes over after launch)
  plan text not null default 'growth' check (plan in ('basic','growth','platinum')),
  seats int not null default 5 check (seats > 0),
  cycle text not null default 'monthly' check (cycle in ('monthly','annual')),
  sub_status text not null default 'trialing' check (sub_status in ('active','trialing','canceled')),
  started_at date not null default current_date, trial_ends_at date, renews_at date not null default current_date,
  card_last4 text not null default '', card_brand text not null default '', confirmation text not null default '',
  payment_customer_id text, -- set by the payment provider (Stripe) after launch
  terms_signer text not null default '', terms_accepted_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

-- Sign-in accounts. One sign-in belongs to one company (through its member row).
create table users (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies on delete cascade,
  email text not null unique, password_hash text not null,
  created_at timestamptz not null default now(), last_login_at timestamptz
);
create table sessions (
  id text primary key, -- sha256 of the cookie token
  user_id uuid not null references users on delete cascade,
  expires_at timestamptz not null, created_at timestamptz not null default now(), user_agent text, ip text
);
create index on sessions (user_id);
create table password_resets (
  token_hash text primary key, user_id uuid not null references users on delete cascade,
  expires_at timestamptz not null, used_at timestamptz
);

create table teams (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  name text not null
);

-- One row per person in a company. user_id links to users once they accept the invite.
create table members (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies on delete cascade,
  user_id uuid unique references users on delete set null,
  name text not null, email text not null, phone text not null default '', title text not null default '',
  role text not null check (role in ('Owner','Admin','Project Manager','Estimator','Foreman','Journeyman','Apprentice')),
  team_id uuid references teams on delete set null, hourly_cost numeric(10,2) not null default 35,
  status text not null default 'Invited' check (status in ('Active','Invited')), invited_at date not null default current_date
);
create unique index members_company_email on members (company_id, lower(email));
create table member_invites (
  token_hash text primary key, company_id uuid not null references companies on delete cascade,
  member_id uuid not null references members on delete cascade, expires_at timestamptz not null, created_at timestamptz not null default now()
);

create table receipts (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  number text not null, date date not null, description text not null, amount numeric(12,2) not null, card_last4 text not null default ''
);

-- Per-company document numbers (EST-1001, JOB-041, CO-002...)
create table counters (
  company_id uuid not null references companies on delete cascade, key text not null, value int not null,
  primary key (company_id, key)
);

create table commodities (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  category text not null, name text not null, unit text not null, unit_cost numeric(12,4) not null default 0,
  labor_hours numeric(10,4) not null default 0, sku text
);
create index on commodities (company_id, lower(name));
create table assemblies (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  name text not null, section text not null, unit text not null default 'EA', parts jsonb not null default '[]', notes text not null default ''
);

create table clients (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  name text not null, contact_name text not null default '', email text not null default '', phone text not null default '',
  address text not null default '', labor_rate numeric(10,2) not null default 50, notes text not null default '',
  created_at date not null default current_date, qbo_id text
);
create table projects (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  client_id uuid not null references clients, name text not null, address text not null default '', start_date date, end_date date,
  member_ids uuid[] not null default '{}', status text not null default 'Bidding' check (status in ('Bidding','Active','Completed','On Hold')),
  description text not null default '', created_at date not null default current_date
);

-- Drawings live in object storage (MinIO bucket); detections and manual measurements are jsonb on the takeoff.
create table takeoffs (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  project_id uuid not null references projects, file_name text not null, file_size_mb numeric(10,2) not null default 0, pages int not null default 1,
  status text not null check (status in ('Uploaded','Analyzing','Ready for review','Approved')), progress int not null default 0,
  detections jsonb not null default '[]', measures jsonb, scales jsonb,
  storage_key text, has_file boolean not null default false,
  uploaded_at timestamptz not null default now(), approved_at timestamptz, estimate_id uuid
);

create table estimates (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  number text not null, project_id uuid not null references projects, takeoff_id uuid references takeoffs on delete set null, title text not null default '',
  status text not null default 'Draft' check (status in ('Draft','Sent','Approved','Declined')),
  labor_rate numeric(10,2) not null, markup_pct numeric(6,2) not null, tax_pct numeric(6,3) not null,
  lines jsonb not null default '[]', proposal jsonb, due_date date, sent_at date, outcome jsonb, job_id uuid,
  created_at date not null default current_date,
  unique (company_id, number)
);

create table jobs (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  number text not null, name text not null, project_id uuid not null references projects, estimate_ids uuid[] not null default '{}',
  site_address text not null default '', start_date date not null, end_date date not null, team_id uuid references teams on delete set null,
  member_ids uuid[] not null default '{}', type text not null default 'Commercial' check (type in ('Residential','Commercial','Industrial')),
  status text not null default 'Scheduled' check (status in ('Scheduled','In Progress','On Hold','Completed')),
  description text not null default '', geofence jsonb not null default '{"lat":39.96,"lng":-82.99,"radiusFt":500}',
  billing text check (billing in ('invoice','payapp')), retainage_pct numeric(5,2), sov jsonb,
  created_at date not null default current_date,
  unique (company_id, number)
);

create table tasks (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  job_id uuid not null references jobs on delete cascade, title text not null, description text not null default '',
  assignee_id uuid references members on delete set null, foreman_id uuid references members on delete set null, start_date date not null, due_date date not null,
  planned_hours numeric(8,2) not null default 0, status text not null default 'To do' check (status in ('To do','In progress','Done')),
  checklist jsonb not null default '[]', created_at date not null default current_date
);
create index on tasks (company_id, job_id);

create table change_orders (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  number text not null, job_id uuid not null references jobs, title text not null, reason text not null default '', materials jsonb not null default '[]',
  labor_hours numeric(8,2) not null default 0, labor_rate numeric(10,2) not null, markup_pct numeric(6,2) not null,
  status text not null default 'Draft' check (status in ('Draft','Submitted','Approved','Rejected')),
  requested_by text not null default '', history jsonb not null default '[]', invoice_id uuid, created_at date not null default current_date
);

create table time_entries (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  number int not null, member_id uuid not null references members, job_id uuid not null references jobs, task_id uuid references tasks on delete set null,
  date date not null, start_time time not null, end_time time not null, break_min int not null default 0, billable boolean not null default true,
  description text not null default '', status text not null default 'Draft' check (status in ('Draft','Submitted','Approved','Rejected')),
  source text not null default 'Web', history jsonb not null default '[]',
  location jsonb -- {lat,lng,accuracyFt,distanceFt,inside} when clocked from the crew app
);
create index on time_entries (company_id, date desc);

create table invoices (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  number text not null, client_id uuid not null references clients, job_id uuid references jobs, lines jsonb not null default '[]',
  tax_pct numeric(6,3) not null default 0, issue_date date not null, due_date date not null,
  status text not null default 'Draft' check (status in ('Draft','Sent','Paid','Void')), paid_at date, notes text not null default '',
  sent_at timestamptz, qbo_id text, unique (company_id, number)
);

create table pay_apps (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  number text not null, app_no int not null, job_id uuid not null references jobs, client_id uuid not null references clients,
  period_to date not null, issue_date date not null, due_date date not null,
  status text not null default 'Draft' check (status in ('Draft','Submitted','Paid')),
  lines jsonb not null default '[]', retainage_pct numeric(5,2) not null, release_retainage boolean not null default false,
  paid_at date, notes text not null default '', history jsonb not null default '[]', qbo_id text, unique (job_id, app_no)
);

create table purchase_orders (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  number text not null, job_id uuid not null references jobs, supplier text not null, cost_code text not null,
  order_date date not null, need_by date not null, status text not null default 'Draft' check (status in ('Draft','Sent','Partially received','Received')),
  lines jsonb not null default '[]', notes text not null default '', history jsonb not null default '[]'
);
create table bills (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  job_id uuid not null references jobs, po_id uuid references purchase_orders on delete set null, supplier text not null, invoice_no text not null,
  cost_code text not null, date date not null, due_date date not null, amount numeric(12,2) not null,
  status text not null default 'Open' check (status in ('Open','Paid')), paid_at date,
  qbo_id text, unique (company_id, supplier, invoice_no)
);

-- Photos and signatures are stored in object storage; the jsonb holds storage keys, the API returns signed URLs.
create table daily_reports (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  job_id uuid not null references jobs on delete cascade, date date not null, author_id uuid not null references members, crew_ids uuid[] not null default '{}',
  weather text not null default '', work_done text not null, issues text not null default '', photos jsonb not null default '[]',
  created_at timestamptz not null default now(),
  unique (job_id, date, author_id)
);
create table tm_tickets (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  number text not null, job_id uuid not null references jobs, date date not null, description text not null,
  labor jsonb not null default '[]', materials jsonb not null default '[]', photos jsonb not null default '[]',
  status text not null default 'Draft' check (status in ('Draft','Signed','Converted')), signature jsonb, co_id uuid references change_orders on delete set null,
  created_by text not null default ''
);
create table permits (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  job_id uuid not null references jobs on delete cascade, number text not null, authority text not null default '', type text not null default '',
  applied_at date not null, issued_at date, expires_at date, inspections jsonb not null default '[]'
);

create table saved_calcs (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  tool text not null, project_id uuid references projects on delete set null, label text not null default '', inputs jsonb not null default '{}',
  result text not null default '', created_at timestamptz not null default now()
);
create table activity (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  at timestamptz not null default now(), by text not null, text text not null, entity_type text, entity_id uuid
);
create index on activity (company_id, at desc);

-- Money received against invoices and pay applications (manual today; card payments and QuickBooks later).
create table payments (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  entity_type text not null check (entity_type in ('invoice','payapp','bill')), entity_id uuid not null,
  amount numeric(12,2) not null, method text not null default 'manual', reference text not null default '',
  provider text, provider_id text, received_at date not null default current_date, created_at timestamptz not null default now()
);
create index on payments (company_id, entity_type, entity_id);

-- Integrations (QuickBooks Online live sync after launch). Tokens are encrypted by the API before they're stored.
create table integration_connections (
  company_id uuid not null references companies on delete cascade, provider text not null,
  status text not null default 'disconnected', realm_id text, tokens_encrypted text, connected_at timestamptz, last_sync_at timestamptz,
  primary key (company_id, provider)
);
-- Outbox: every change an integration cares about is queued here, so live sync can replay history when it's switched on.
create table sync_outbox (
  id bigserial primary key, company_id uuid not null references companies on delete cascade,
  provider text not null, entity_type text not null, entity_id uuid not null, action text not null,
  status text not null default 'pending' check (status in ('pending','done','failed','skipped')),
  attempts int not null default 0, last_error text, created_at timestamptz not null default now(), processed_at timestamptz
);
create index on sync_outbox (provider, status, id);

-- AI takeoff job queue, shared with the Python service (services/ai). Python claims a queued row with
--   update ai_jobs set status='running', locked_at=now(), attempts=attempts+1
--   where id=(select id from ai_jobs where status='queued' order by created_at for update skip locked limit 1) returning *
-- then reports to the Node internal API (/internal/ai-jobs/:id/progress|complete|fail, HMAC signed).
-- 'waiting_file' means the takeoff row exists but the PDF upload hasn't finished; Node flips it to 'queued'.
-- No customer data lives here beyond ids and storage keys, so the worker's database role only gets this table.
create table ai_jobs (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  takeoff_id uuid not null references takeoffs on delete cascade,
  kind text not null default 'analyze' check (kind in ('analyze','find_similar')),
  status text not null default 'waiting_file' check (status in ('waiting_file','queued','running','done','failed','canceled')),
  input jsonb not null default '{}', progress int not null default 0, stage text, result_key text, error jsonb,
  attempts int not null default 0, max_attempts int not null default 3, locked_at timestamptz,
  model_version text, ms int, applied_at timestamptz,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index ai_jobs_ready on ai_jobs (created_at) where status = 'queued';
create index on ai_jobs (takeoff_id);
create or replace function ai_jobs_touch() returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  if new.status = 'queued' and (tg_op = 'INSERT' or old.status is distinct from 'queued') then perform pg_notify('ai_jobs', new.id::text); end if;
  return new;
end $$;
create trigger ai_jobs_touch before insert or update on ai_jobs for each row execute function ai_jobs_touch();

-- What the AI found, as written by the Python service (results/{takeoffId}/{jobId}.json), loaded once per job.
-- The review screen works from takeoffs.detections; these keep the full geometry for the drawing viewer.
create table takeoff_results (
  job_id uuid primary key references ai_jobs on delete cascade, company_id uuid not null references companies on delete cascade,
  takeoff_id uuid not null references takeoffs on delete cascade, kind text not null,
  sheets jsonb not null default '[]', legend jsonb not null default '[]', items jsonb not null default '[]',
  runs jsonb not null default '[]', panel_schedules jsonb not null default '[]', raw_key text not null,
  model_version text, created_at timestamptz not null default now()
);
create index on takeoff_results (takeoff_id);

-- Row-level security. FORCE applies it to the table owner too, so it holds even if the API connects as the owner.
do $$
declare t text;
begin
  foreach t in array array['members','teams','receipts','counters','commodities','assemblies','clients','projects','takeoffs','estimates',
    'jobs','tasks','change_orders','time_entries','invoices','pay_apps','purchase_orders','bills','daily_reports','tm_tickets','permits',
    'saved_calcs','activity','payments','integration_connections','sync_outbox','takeoff_results'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy company_rows on %I using (company_id = my_company() or is_system()) with check (company_id = my_company() or is_system())', t);
  end loop;
end $$;
alter table companies enable row level security;
alter table companies force row level security;
create policy own_company on companies using (id = my_company() or is_system()) with check (id = my_company() or is_system());
