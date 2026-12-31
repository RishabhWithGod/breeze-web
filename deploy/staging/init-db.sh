#!/bin/bash
# Runs once, the first time the Postgres container starts with an empty data folder.
# breeze_owner owns the tables, breeze_app is what the API uses, breeze_ai only sees the AI job queue.
set -euo pipefail
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v owner_pw="$DB_OWNER_PASSWORD" -v app_pw="$DB_APP_PASSWORD" -v ai_pw="$DB_AI_PASSWORD" <<'SQL'
create role breeze_owner login password :'owner_pw';
create role breeze_app login password :'app_pw';
create role breeze_ai login password :'ai_pw';
create database breeze owner breeze_owner;
\c breeze
create extension if not exists pgcrypto;
grant connect on database breeze to breeze_app, breeze_ai;
grant usage on schema public to breeze_app, breeze_ai;
SQL
