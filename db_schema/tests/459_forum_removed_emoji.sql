-- A removed server emoji on a forum's tag and default reaction, after
-- 20261221200001_forum_removed_emoji.sql: the form saves with it, and no other tag takes it.
--
-- Fixture server_1: alice owns it.

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(5);

INSERT INTO public.channels (id, server_id, name, type)
VALUES ('f0f10000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'help', 15);
INSERT INTO public.emojis (id, name, url, server_id, scope, uploader)
VALUES ('f0f1e000-0000-0000-0000-000000000001', 'gone_emoji', 'https://emoji.test/gone.png',
        '55555555-0000-0000-0000-000000000005', 'server', '11111111-0000-0000-0000-000000000001');
INSERT INTO public.forum_tags (id, channel_id, name, emoji_id, position) VALUES
    ('f0f1a000-0000-0000-0000-000000000001', 'f0f10000-0000-0000-0000-000000000001', 'question',
     'f0f1e000-0000-0000-0000-000000000001', 0),
    ('f0f1a000-0000-0000-0000-000000000002', 'f0f10000-0000-0000-0000-000000000001', 'bug', NULL, 1);
UPDATE public.forum_settings SET default_reaction_emoji = NULL,
       default_reaction_emoji_id = 'f0f1e000-0000-0000-0000-000000000001'
 WHERE channel_id = 'f0f10000-0000-0000-0000-000000000001';

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT public.remove_emoji('f0f1e000-0000-0000-0000-000000000001');

SELECT is(
    (SELECT array_agg(name || ':' || COALESCE(emoji_id::text, '-') ORDER BY position)
       FROM public.save_forum_tags('f0f10000-0000-0000-0000-000000000001',
        '[{"id": "f0f1a000-0000-0000-0000-000000000001", "name": "question",
           "emoji_id": "f0f1e000-0000-0000-0000-000000000001"},
          {"id": "f0f1a000-0000-0000-0000-000000000002", "name": "bugs"}]')),
    ARRAY['question:f0f1e000-0000-0000-0000-000000000001', 'bugs:-'],
    'another tag is renamed while one has a removed emoji, which it keeps');
SELECT throws_ok(
    $q$SELECT public.save_forum_tags('f0f10000-0000-0000-0000-000000000001',
         '[{"id": "f0f1a000-0000-0000-0000-000000000002", "name": "bugs",
            "emoji_id": "f0f1e000-0000-0000-0000-000000000001"}]')$q$,
    '22023', 'FORUM_EMOJI_UNKNOWN', 'a tag without it cannot take the removed emoji');
SELECT throws_ok(
    $q$SELECT public.save_forum_tags('f0f10000-0000-0000-0000-000000000001',
         '[{"name": "new", "emoji_id": "f0f1e000-0000-0000-0000-000000000001"}]')$q$,
    '22023', 'FORUM_EMOJI_UNKNOWN', 'nor can a new tag');
SELECT is(
    (SELECT default_sort || ':' || default_reaction_emoji_id
       FROM public.update_forum_settings('f0f10000-0000-0000-0000-000000000001', 'creation', 'list', false,
            NULL, 'f0f1e000-0000-0000-0000-000000000001')),
    'creation:f0f1e000-0000-0000-0000-000000000001', 'the settings save with a removed default reaction');
SELECT lives_ok(
    $q$SELECT public.update_forum_settings('f0f10000-0000-0000-0000-000000000001', 'creation', 'list', false)$q$,
    'which can be cleared');

SELECT * FROM finish();
ROLLBACK;
