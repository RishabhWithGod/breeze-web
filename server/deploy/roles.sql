-- Run once as the postgres superuser on the VPS (psql -f deploy/roles.sql), then run the API's migrations as breeze_owner.
-- breeze_owner owns the schema; breeze_app is what the API connects as at runtime; breeze_ai is the Python worker.
-- Change the passwords.
create role breeze_owner login password 'change-me-owner';
create role breeze_app login password 'change-me-app';
create role breeze_ai login password 'change-me-ai';
create database breeze owner breeze_owner;
\c breeze
create extension if not exists pgcrypto;
grant connect on database breeze to breeze_app, breeze_ai;
grant usage on schema public to breeze_app, breeze_ai;

-- After the first migration (npm run migrate with DATABASE_URL pointing at breeze_owner), run deploy/grants.sql.
