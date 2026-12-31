-- First-run setup: when the company finished (or skipped) the welcome steps in the web app.
-- Companies that already exist are treated as set up, so only new sign-ups see the steps.
alter table companies add column if not exists onboarded_at timestamptz;
set local app.system = 'on';
update companies set onboarded_at = coalesce(onboarded_at, created_at, now());
