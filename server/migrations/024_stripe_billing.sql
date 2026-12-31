-- Real Stripe subscriptions for "subscribe after the free trial" (web Settings > Plan & billing and the mobile
-- apps), replacing the old demo card-entry path. companies.payment_customer_id already existed (unused until now).
alter table companies add column if not exists payment_past_due boolean not null default false;

-- Dedupes Stripe webhook events (Stripe can and does deliver the same event more than once).
create table if not exists stripe_events (
  id text primary key,
  type text not null,
  processed_at timestamptz not null default now()
);
