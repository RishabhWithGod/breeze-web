-- QuickBooks id of each payment once it has been sent there, so a payment is never sent twice.
alter table payments add column if not exists qbo_id text;
