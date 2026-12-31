-- Phase 2C: fire alarm, low-voltage and service jobs; change requests on submitted or approved time.
alter table jobs drop constraint if exists jobs_type_check;
alter table jobs add constraint jobs_type_check check (type in ('Residential','Commercial','Industrial','Fire Alarm','Low Voltage','Service'));
alter table time_entries add column if not exists change_request jsonb;
