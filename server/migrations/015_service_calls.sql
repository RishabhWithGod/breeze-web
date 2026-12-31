-- Service work outside estimating: customer sites (store numbers, site ids, fences), repeat-call templates, and calls
-- with visits, materials, photos, supervisor review and the invoice they were billed on.
create table if not exists service_sites (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  client_id uuid not null references clients on delete cascade, name text not null, store_number text not null default '',
  site_code text not null default '', address text not null default '', geofence jsonb, contact_name text not null default '',
  contact_phone text not null default '', notes text not null default '', active boolean not null default true,
  created_at date not null default current_date
);
create unique index if not exists service_sites_store on service_sites (company_id, client_id, lower(store_number)) where store_number <> '';
create table if not exists service_templates (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  name text not null, description text not null default '', priority text not null default 'Routine' check (priority in ('Routine','Urgent','Emergency')),
  checklist jsonb not null default '[]', materials jsonb not null default '[]', est_hours numeric not null default 0
);
create table if not exists service_calls (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references companies on delete cascade,
  number text not null, client_id uuid not null references clients, site_id uuid not null references service_sites,
  template_id uuid references service_templates on delete set null, callback_of uuid references service_calls on delete set null,
  title text not null, description text not null default '', priority text not null default 'Routine' check (priority in ('Routine','Urgent','Emergency')),
  status text not null default 'Open' check (status in ('Open','Scheduled','In Progress','Done','Approved','Invoiced','Cancelled')),
  tech_ids uuid[] not null default '{}', scheduled_for date, checklist jsonb not null default '[]', visits jsonb not null default '[]',
  materials jsonb not null default '[]', notes text not null default '', photos jsonb not null default '[]', review jsonb,
  invoice_id uuid references invoices on delete set null, customer_ref text not null default '',
  created_at timestamptz not null default now(), history jsonb not null default '[]'
);
create index if not exists service_calls_site on service_calls (company_id, site_id);
do $$
declare t text;
begin
  foreach t in array array['service_sites','service_templates','service_calls'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('drop policy if exists company_rows on %I', t);
    execute format('create policy company_rows on %I using (company_id = my_company() or is_system()) with check (company_id = my_company() or is_system())', t);
  end loop;
end $$;
