-- 008 marked existing companies as set up, but it ran without the system flag, so row-level security on companies
-- hid every row and the update changed nothing: existing workspaces were shown the welcome steps again.
-- Redo it with the flag, for companies that existed when 008 ran (sign-ups since then keep their real progress).
set local app.system = 'on';
update companies set onboarded_at = coalesce(created_at, now())
where onboarded_at is null
  and created_at <= coalesce((select applied_at from schema_migrations where name = '008_company_onboarding.sql'), '-infinity'::timestamptz);
