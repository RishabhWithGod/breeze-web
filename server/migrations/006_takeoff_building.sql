-- Building view: floors per sheet, ceiling heights, and notes pinned in the 3D model (photos live in storage).
alter table takeoffs add column if not exists building jsonb;
