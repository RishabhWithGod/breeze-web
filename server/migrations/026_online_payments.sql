-- Clients paying invoices online. Each company connects its own Stripe account (integration_connections, provider
-- 'stripe', realm_id = the account); every payment page opened for an invoice is kept here until it is settled, so a
-- payment is recorded once, whether Stripe's webhook, the client coming back, or the regular check sees it first.
create table if not exists online_payments (
  session_id text primary key, company_id uuid not null references companies on delete cascade,
  invoice_id uuid not null references invoices on delete cascade, account_id text not null,
  amount numeric(12,2) not null, url text not null default '',
  status text not null default 'open' check (status in ('open','processing','paid','failed','expired')),
  expires_at timestamptz not null, created_at timestamptz not null default now(), settled_at timestamptz
);
create index if not exists online_payments_invoice on online_payments (company_id, invoice_id);
create index if not exists online_payments_waiting on online_payments (created_at) where status in ('open','processing');
alter table online_payments enable row level security;
alter table online_payments force row level security;
drop policy if exists company_rows on online_payments;
create policy company_rows on online_payments using (company_id = my_company() or is_system()) with check (company_id = my_company() or is_system());
create unique index if not exists payments_provider_once on payments (provider, provider_id) where provider is not null and provider_id is not null;
