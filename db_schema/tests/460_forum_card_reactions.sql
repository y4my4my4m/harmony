-- starter.reactions of list_forum_posts, 20261221300001_forum_card_reactions.sql: every emoji on a
-- post's first message with its count and the caller's own, no reactors, in the order they were
-- added; reaction_count and reacted stay the default reaction's.
--
-- Fixture server_1: alice owns it, bob is a member.

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(8);

INSERT INTO public.channels (id, server_id, name, type)
VALUES ('f0f20000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'suggestions', 15);
INSERT INTO public.emojis (id, name, url, server_id, scope, uploader)
VALUES ('f0f2e000-0000-0000-0000-000000000001', 'card_emoji', 'https://emoji.test/card.png',
        '55555555-0000-0000-0000-000000000005', 'server', '11111111-0000-0000-0000-000000000001');
UPDATE public.forum_settings SET default_reaction_emoji = '👍', default_reaction_emoji_id = NULL
 WHERE channel_id = 'f0f20000-0000-0000-0000-000000000001';

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT set_config('t.voted', public.create_forum_post('f0f20000-0000-0000-0000-000000000001', 'Dark mode', '{}',
    '{"content": [{"type": "text", "text": "please"}]}') ->> 'thread_id', true);
SELECT set_config('t.quiet', public.create_forum_post('f0f20000-0000-0000-0000-000000000001', 'Light mode', '{}',
    '{"content": [{"type": "text", "text": "please"}]}') ->> 'thread_id', true);

SELECT tests.clear_authentication();
SELECT set_config('t.starter', (SELECT m.id::text FROM public.messages m
    WHERE m.thread_id = current_setting('t.voted')::uuid ORDER BY m.created_at, m.id LIMIT 1), true);
INSERT INTO public.messages (channel_id, thread_id, user_id, content, created_at)
VALUES ('f0f20000-0000-0000-0000-000000000001', current_setting('t.voted')::uuid, '11111111-0000-0000-0000-000000000001',
        '[{"type": "text", "text": "a reply"}]', now() + interval '1 minute');
INSERT INTO public.reactions (message_id, user_id, emoji_id, custom_emoji_content, channel_id, created_at) VALUES
    (current_setting('t.starter')::uuid, '11111111-0000-0000-0000-000000000001', NULL, '👍',
     'f0f20000-0000-0000-0000-000000000001', now() + interval '1 second'),
    (current_setting('t.starter')::uuid, '11111111-0000-0000-0000-000000000001', 'f0f2e000-0000-0000-0000-000000000001', NULL,
     'f0f20000-0000-0000-0000-000000000001', now() + interval '2 seconds'),
    (current_setting('t.starter')::uuid, '22222222-0000-0000-0000-000000000002', 'f0f2e000-0000-0000-0000-000000000001', NULL,
     'f0f20000-0000-0000-0000-000000000001', now() + interval '3 seconds');
INSERT INTO public.reactions (message_id, user_id, custom_emoji_content, channel_id)
SELECT m.id, '22222222-0000-0000-0000-000000000002', '🎉', m.channel_id
  FROM public.messages m
 WHERE m.thread_id = current_setting('t.voted')::uuid AND m.id <> current_setting('t.starter')::uuid;

CREATE FUNCTION tests.card(p_thread uuid)
RETURNS TABLE (reactions jsonb, reaction_count integer, reacted boolean)
LANGUAGE sql AS $$
    SELECT l.starter -> 'reactions', l.reaction_count, l.reacted
      FROM public.list_forum_posts('f0f20000-0000-0000-0000-000000000001') l WHERE l.id = p_thread
$$;

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is((SELECT reactions FROM tests.card(current_setting('t.voted')::uuid)),
    '[{"emoji_id": null, "custom_emoji_content": "👍", "emoji_name": "👍", "emoji_url": null, "emoji_removed": false,
       "reaction_count": 1, "current_user_reacted": false},
      {"emoji_id": "f0f2e000-0000-0000-0000-000000000001", "custom_emoji_content": null, "emoji_name": "card_emoji",
       "emoji_url": "https://emoji.test/card.png", "emoji_removed": false,
       "reaction_count": 2, "current_user_reacted": true}]'::jsonb,
    'the starter''s emoji in the order they were added, without reactors and without a reply''s');
SELECT is((SELECT reaction_count || ' ' || reacted FROM tests.card(current_setting('t.voted')::uuid)),
    '1 false', 'reaction_count and reacted are the default reaction''s');
SELECT is((SELECT reactions FROM tests.card(current_setting('t.quiet')::uuid)),
    '[]'::jsonb, 'a post without reactions has an empty list');

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT is((SELECT reaction_count || ' ' || reacted FROM tests.card(current_setting('t.voted')::uuid)),
    '1 true', 'reacted is the caller''s own');

SELECT tests.clear_authentication();
UPDATE public.forum_settings SET default_reaction_emoji = NULL,
       default_reaction_emoji_id = 'f0f2e000-0000-0000-0000-000000000001'
 WHERE channel_id = 'f0f20000-0000-0000-0000-000000000001';
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is((SELECT reaction_count || ' ' || reacted FROM tests.card(current_setting('t.voted')::uuid)),
    '2 true', 'a server emoji as the default reaction is counted by its id');

SELECT tests.clear_authentication();
UPDATE public.forum_settings SET default_reaction_emoji = NULL, default_reaction_emoji_id = NULL
 WHERE channel_id = 'f0f20000-0000-0000-0000-000000000001';
UPDATE public.reactions SET emoji_id = NULL, custom_emoji_content = ':card_emoji:', metadata = '{"emoji_removed": true}'
 WHERE emoji_id = 'f0f2e000-0000-0000-0000-000000000001';
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is((SELECT reaction_count || ' ' || reacted FROM tests.card(current_setting('t.voted')::uuid)),
    '0 false', 'without a default reaction the count is 0');
SELECT is((SELECT jsonb_array_length(reactions) FROM tests.card(current_setting('t.voted')::uuid)),
    2, 'and the reactions are listed');
SELECT is((SELECT reactions #> '{1,emoji_removed}' FROM tests.card(current_setting('t.voted')::uuid)),
    'true'::jsonb, 'an emoji an admin purged is marked');

SELECT tests.clear_authentication();
SELECT * FROM finish();
ROLLBACK;
