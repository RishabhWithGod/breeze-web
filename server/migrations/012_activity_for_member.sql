-- Activity meant for one person (their time was approved or rejected). Field roles see these only when they are about
-- them, or when they look after the crew; the office sees them all.
alter table activity add column if not exists member_id uuid references members on delete set null;
