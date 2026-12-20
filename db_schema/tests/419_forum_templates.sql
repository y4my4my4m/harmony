-- Server templates carry forums after 20261203100003_forum_templates.sql.
--
-- Fixture server_1 (alice owns it). Added: forum help419 with guidelines, sorted by creation
-- in a gallery, requiring a tag, reacting with a thumbs up, and three tags: question (❓),
-- solved (moderated) and party with a server emoji. mallory creates the copy.

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(17);

INSERT INTO public.emojis (id, name, url, server_id, uploader, scope)
VALUES ('f4190000-0000-0000-0000-0000000000e1', 'party419', 'https://cdn.test/party.png',
        '55555555-0000-0000-0000-000000000005', '11111111-0000-0000-0000-000000000001', 'server');
INSERT INTO public.channels (id, server_id, name, type, description)
VALUES ('f4190000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'help419', 15,
        'Search first, then ask.');
INSERT INTO public.forum_tags (channel_id, name, emoji, emoji_id, moderated, position) VALUES
    ('f4190000-0000-0000-0000-000000000001', 'question', '❓', NULL, false, 0),
    ('f4190000-0000-0000-0000-000000000001', 'solved', NULL, NULL, true, 1),
    ('f4190000-0000-0000-0000-000000000001', 'party', NULL, 'f4190000-0000-0000-0000-0000000000e1', false, 2);
UPDATE public.forum_settings
   SET default_sort = 'creation', default_layout = 'gallery', require_tag = true, default_reaction_emoji = '👍'
 WHERE channel_id = 'f4190000-0000-0000-0000-000000000001';

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT ok(set_config('t419.tpl', public.export_server_template('55555555-0000-0000-0000-000000000005')::text, true)
          IS NOT NULL, 'the owner exports a server with a forum');
SELECT tests.clear_authentication();

CREATE FUNCTION pg_temp.forum(p_tpl jsonb) RETURNS jsonb LANGUAGE sql AS $fn$
  SELECT c FROM jsonb_array_elements(p_tpl -> 'channels') c WHERE c ->> 'name' = 'help419'
$fn$;

SELECT is((pg_temp.forum(current_setting('t419.tpl')::jsonb) ->> 'type')::integer, 15, 'the forum is exported');
SELECT is(pg_temp.forum(current_setting('t419.tpl')::jsonb) ->> 'description', 'Search first, then ask.',
          'with its guidelines');
SELECT is((pg_temp.forum(current_setting('t419.tpl')::jsonb) -> 'forum') - 'tags',
          '{"sort": "creation", "layout": "gallery", "require_tag": true, "default_reaction": "👍"}'::jsonb,
          'and its settings');
SELECT is(pg_temp.forum(current_setting('t419.tpl')::jsonb) #> '{forum,tags}',
          '[{"name": "question", "emoji": "❓", "moderated": false},
            {"name": "solved", "emoji": null, "moderated": true},
            {"name": "party", "emoji": null, "moderated": false}]'::jsonb,
          'and its tags in order, a server emoji left out');
SELECT ok(current_setting('t419.tpl') !~* '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',
          'the export carries no uuid');
SELECT ok((SELECT bool_and(c -> 'forum' = 'null'::jsonb) FROM jsonb_array_elements(current_setting('t419.tpl')::jsonb -> 'channels') c
            WHERE (c ->> 'type')::integer <> 15),
          'other channels carry no forum');

-- Round trip ----------------------------------------------------------------------------------------
SELECT tests.authenticate_as('cccccccc-0000-0000-0000-000000000003');
SELECT ok(set_config('t419.copy',
                     public.create_server_from_template('Copy419', current_setting('t419.tpl')::jsonb)::text, true)
          IS NOT NULL, 'a server is created from it');
SELECT tests.clear_authentication();

CREATE FUNCTION pg_temp.copy_forum() RETURNS uuid LANGUAGE sql AS $fn$
  SELECT id FROM public.channels WHERE server_id = current_setting('t419.copy')::uuid AND name = 'help419'
$fn$;

SELECT is((SELECT type::integer || ' ' || description FROM public.channels WHERE id = pg_temp.copy_forum()),
          '15 Search first, then ask.', 'the copy has the forum and its guidelines');
SELECT is((SELECT default_sort || ' ' || default_layout || ' ' || require_tag || ' ' || default_reaction_emoji
             FROM public.forum_settings WHERE channel_id = pg_temp.copy_forum()),
          'creation gallery true 👍', 'its settings');
SELECT is((SELECT array_agg(name || ' ' || COALESCE(emoji, '-') || ' ' || moderated ORDER BY position)
             FROM public.forum_tags WHERE channel_id = pg_temp.copy_forum()),
          ARRAY['question ❓ false', 'solved - true', 'party - false'], 'and its tags');

-- Validation ----------------------------------------------------------------------------------------
CREATE FUNCTION pg_temp.tpl(p_channel jsonb) RETURNS jsonb LANGUAGE sql AS $fn$
  SELECT jsonb_build_object('format', 'harmony.server-template', 'version', 1,
                            'channels', jsonb_build_array(jsonb_build_object('ref', 'ch1', 'name', 'help') || p_channel))
$fn$;

SELECT throws_like($q$SELECT public.server_template_canonical(pg_temp.tpl('{"type": 2}'))$q$,
                   'TEMPLATE_INVALID: channels[0].type is 0, 1 or 15', 'a channel type other than text, voice or forum is refused');
SELECT throws_like($q$SELECT public.server_template_canonical(pg_temp.tpl(
                     '{"type": 15, "forum": {"tags": [{"name": "Bug"}, {"name": "bug"}]}}'))$q$,
                   'TEMPLATE_INVALID: channels[0].forum.tags has two tags named%', 'two tags of one name are refused');
SELECT throws_like($q$SELECT public.server_template_canonical(pg_temp.tpl('{"type": 15, "forum": {"sort": "hot"}}'))$q$,
                   'TEMPLATE_INVALID: channels[0].forum.sort%', 'an unknown sort is refused');
SELECT throws_like($q$SELECT public.server_template_canonical(pg_temp.tpl(jsonb_build_object('type', 15, 'forum',
                     jsonb_build_object('tags', (SELECT jsonb_agg(jsonb_build_object('name', 't' || i)) FROM generate_series(1, 21) i)))))$q$,
                   'TEMPLATE_INVALID: channels[0].forum.tags holds at most 20 items', 'a 21st tag is refused');
SELECT is(public.server_template_canonical(pg_temp.tpl('{"type": 15, "forum": {"require_tag": true}}')) #> '{channels,0,forum}',
          '{"sort": "activity", "layout": "list", "require_tag": false, "default_reaction": null, "tags": []}'::jsonb,
          'a forum without tags requires none, and absent settings take the defaults');
SELECT is(public.server_template_canonical(pg_temp.tpl('{"type": 0, "forum": {"sort": "hot"}}')) #> '{channels,0,forum}',
          'null'::jsonb, 'a text channel''s forum section is ignored');

SELECT * FROM finish();
ROLLBACK;
