-- Notes from the AI's latest analysis that the reviewer should see on the takeoff (for example, the AI cost limit was reached).
alter table takeoffs add column if not exists ai_notices jsonb not null default '[]';
