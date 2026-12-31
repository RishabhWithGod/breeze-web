#!/bin/sh
# Runs once, the first time the aakash-db volume is empty. Creates the role/db the dump expects (including the
# dump's original owner role, so its "ALTER TABLE ... OWNER TO breeze_app" lines succeed instead of erroring out
# and aborting the rest of the restore), then loads the dump.
set -e
psql -v ON_ERROR_STOP=1 --username postgres <<-SQL
  CREATE ROLE breeze WITH LOGIN PASSWORD '$AAKASH_DB_PASSWORD';
  CREATE ROLE breeze_app;
  CREATE DATABASE breeze_ai OWNER breeze;
SQL
psql -v ON_ERROR_STOP=1 --username postgres --dbname breeze_ai -f /dump/dump-breeze_db-202611061912.sql
psql -v ON_ERROR_STOP=1 --username postgres --dbname breeze_ai <<-SQL
  GRANT ALL ON SCHEMA public TO breeze;
  GRANT ALL ON ALL TABLES IN SCHEMA public TO breeze;
  GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO breeze;
SQL
