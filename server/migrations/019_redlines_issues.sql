-- Redlines drawn on takeoff sheets (red clouds, lines, arrows and text). Notes only: they never change quantities.
alter table takeoffs add column if not exists redlines jsonb;
