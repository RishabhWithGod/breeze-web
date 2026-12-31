-- Run as breeze_owner after each migration that adds tables (safe to re-run).
grant select, insert, update, delete on all tables in schema public to breeze_app;
grant usage, select on all sequences in schema public to breeze_app;
grant execute on all functions in schema public to breeze_app;
-- The Python AI service sees only its queue.
revoke all on all tables in schema public from breeze_ai;
grant select, update on ai_jobs to breeze_ai;
-- The custom AI reads approved takeoffs it analyzed to collect training labels (labels.py): these columns only.
grant select (id, status, detections, storage_key) on takeoffs to breeze_ai;
-- Tables added by later migrations get the same grants automatically.
alter default privileges in schema public grant select, insert, update, delete on tables to breeze_app;
alter default privileges in schema public grant usage, select on sequences to breeze_app;
