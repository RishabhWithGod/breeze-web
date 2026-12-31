-- Mix-and-match signup: seats split across tiers in one purchase (capped at 25 total). companies.plan/seats
-- stay as the dominant tier + total seats for every existing display; this column is the source of truth for
-- billing when more than one tier is in use (see activate() in account.ts).
alter table companies add column if not exists plan_seats jsonb not null default '{}'::jsonb;
update companies set plan_seats = jsonb_build_object(plan, seats) where plan_seats = '{}'::jsonb;
