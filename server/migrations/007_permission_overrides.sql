-- Custom permissions: an owner or admin can turn individual Field App permissions on or off per field role.
-- Only the cells that differ from the built-in defaults are stored, e.g. {"Journeyman": {"signTM": true}}.
alter table companies add column if not exists permissions jsonb not null default '{}'::jsonb;
