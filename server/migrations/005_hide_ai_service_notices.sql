-- Problems with the outside AI service are emailed to the operator now, never shown in the app: clear what was stored.
-- These updates cover every company, so they run as system work (see is_system()).
select set_config('app.system', 'on', true);
update takeoffs set ai_notices = '[]' where ai_notices <> '[]';
update activity set text = regexp_replace(text, '\.\s+Claude.*$', '') where text like '%Claude%';
