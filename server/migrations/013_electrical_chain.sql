-- Phase 2A: the electrical chain on a takeoff (panels, circuits, device links, approved wire and conduit), a full
-- change history per takeoff, drawing revisions, and saved estimate versions with their adjustments.
alter table takeoffs add column if not exists electrical jsonb;
alter table takeoffs add column if not exists history jsonb default '[]';
alter table takeoffs add column if not exists revision_of uuid references takeoffs on delete set null;
alter table takeoffs add column if not exists revision text;
alter table estimates add column if not exists versions jsonb default '[]';
alter table estimates add column if not exists adjustments jsonb;
alter table estimates add column if not exists history jsonb default '[]';
