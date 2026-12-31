-- A check-in closed by the office (or by signing out of the Field App) now becomes a time entry on the server, since
-- the phone does not send one for it. The link lets a later entry for the same check-in join it instead of clashing.
alter table time_entries add column if not exists clock_in_id uuid references clock_ins on delete set null;
create unique index if not exists time_entries_clock_in on time_entries (clock_in_id) where clock_in_id is not null;
