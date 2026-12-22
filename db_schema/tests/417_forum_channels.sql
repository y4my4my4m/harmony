-- Forum channels after 20261203100001_forum_channels.sql.
--
-- Fixture server_1: alice owns it, bob is a member, mallory is not. A forum is added with six
-- tags, the second moderated, and a thumbs-up default reaction.

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(67);

INSERT INTO public.channels (id, server_id, name, type)
VALUES ('f0f00000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'help', 15);

INSERT INTO public.forum_tags (id, channel_id, name, moderated, position) VALUES
    ('f0f0a000-0000-0000-0000-000000000001', 'f0f00000-0000-0000-0000-000000000001', 'question', false, 0),
    ('f0f0a000-0000-0000-0000-000000000002', 'f0f00000-0000-0000-0000-000000000001', 'solved', true, 1),
    ('f0f0a000-0000-0000-0000-000000000003', 'f0f00000-0000-0000-0000-000000000001', 'bug', false, 2),
    ('f0f0a000-0000-0000-0000-000000000004', 'f0f00000-0000-0000-0000-000000000001', 'idea', false, 3),
    ('f0f0a000-0000-0000-0000-000000000005', 'f0f00000-0000-0000-0000-000000000001', 'meta', false, 4),
    ('f0f0a000-0000-0000-0000-000000000006', 'f0f00000-0000-0000-0000-000000000001', 'art', false, 5);

INSERT INTO public.servers (id, name, owner)
VALUES ('f0f05000-0000-0000-0000-000000000002', 'Elsewhere', '11111111-0000-0000-0000-000000000001');
INSERT INTO public.emojis (id, name, url, server_id, scope, uploader) VALUES
    ('f0f0e000-0000-0000-0000-000000000001', 'own_emoji', 'https://emoji.test/own.png',
     '55555555-0000-0000-0000-000000000005', 'server', '11111111-0000-0000-0000-000000000001'),
    ('f0f0e000-0000-0000-0000-000000000002', 'away_emoji', 'https://emoji.test/away.png',
     'f0f05000-0000-0000-0000-000000000002', 'server', '11111111-0000-0000-0000-000000000001');

-- ---------------------------------------------------------------------------
-- Permission bit and channel
-- ---------------------------------------------------------------------------

SELECT is((public.permission_bit_names())[33], 'MANAGE_THREADS', 'MANAGE_THREADS is bit 32');
SELECT ok(
    public.has_permission('11111111-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005',
                          'MANAGE_THREADS', 'f0f00000-0000-0000-0000-000000000001'),
    'the owner holds MANAGE_THREADS');
SELECT ok(
    NOT public.has_permission('22222222-0000-0000-0000-000000000002', '55555555-0000-0000-0000-000000000005',
                              'MANAGE_THREADS', 'f0f00000-0000-0000-0000-000000000001'),
    'a member does not');
SELECT is(
    (SELECT default_sort || '/' || default_layout || '/' || require_tag::text
       FROM public.forum_settings WHERE channel_id = 'f0f00000-0000-0000-0000-000000000001'),
    'activity/list/false', 'a new forum has its settings row');
SELECT throws_ok(
    $q$UPDATE public.channels SET type = 0 WHERE id = 'f0f00000-0000-0000-0000-000000000001'$q$,
    '22023', NULL, 'a forum stays a forum');
SELECT throws_ok(
    $q$UPDATE public.channels SET type = 15 WHERE id = '66666666-0000-0000-0000-000000000006'$q$,
    '22023', NULL, 'a text channel does not become a forum');

UPDATE public.forum_settings SET default_reaction_emoji = '👍'
 WHERE channel_id = 'f0f00000-0000-0000-0000-000000000001';

-- ---------------------------------------------------------------------------
-- Posting
-- ---------------------------------------------------------------------------

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');

SELECT lives_ok(
    $q$SELECT set_config('t.post', (public.create_forum_post(
         'f0f00000-0000-0000-0000-000000000001', '  How do I export?  ',
         ARRAY['f0f0a000-0000-0000-0000-000000000003', 'f0f0a000-0000-0000-0000-000000000001',
               'f0f0a000-0000-0000-0000-000000000003']::uuid[],
         '{"content": [{"type": "text", "text": "Where is the export button"}]}'::jsonb) ->> 'thread_id'), true)$q$,
    'a member opens a post with tags and a starter');

SELECT tests.clear_authentication();

SELECT is(
    (SELECT name FROM public.threads WHERE id = current_setting('t.post')::uuid),
    'How do I export?', 'the title is trimmed');
SELECT is(
    (SELECT applied_tags FROM public.threads WHERE id = current_setting('t.post')::uuid),
    ARRAY['f0f0a000-0000-0000-0000-000000000003', 'f0f0a000-0000-0000-0000-000000000001']::uuid[],
    'tags keep their order without repeats');
SELECT ok(
    (SELECT m.is_system AND m.metadata ->> 'type' = 'thread_created' AND (m.metadata ->> 'standalone')::boolean
       FROM public.threads t JOIN public.messages m ON m.id = t.parent_message_id
      WHERE t.id = current_setting('t.post')::uuid),
    'the post''s parent is the forum''s started-a-thread notice');
SELECT is(
    (SELECT array_agg(user_id::text || ':' || (content -> 0 ->> 'text'))
       FROM public.messages WHERE thread_id = current_setting('t.post')::uuid),
    ARRAY['22222222-0000-0000-0000-000000000002:Where is the export button'],
    'the starter is the post''s one message, by the caller');
SELECT is(
    (SELECT message_count FROM public.threads WHERE id = current_setting('t.post')::uuid),
    1, 'the starter counts');

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');

SELECT throws_ok(
    $q$SELECT public.create_forum_post('f0f00000-0000-0000-0000-000000000001', '   ', '{}',
         '{"content": [{"type": "text", "text": "x"}]}')$q$,
    '22023', NULL, 'a blank title is refused');
SELECT throws_ok(
    $q$SELECT public.create_forum_post('f0f00000-0000-0000-0000-000000000001', 'six tags',
         ARRAY['f0f0a000-0000-0000-0000-000000000001', 'f0f0a000-0000-0000-0000-000000000003',
               'f0f0a000-0000-0000-0000-000000000004', 'f0f0a000-0000-0000-0000-000000000005',
               'f0f0a000-0000-0000-0000-000000000006', 'f0f0a000-0000-0000-0000-000000000002']::uuid[],
         '{"content": [{"type": "text", "text": "x"}]}')$q$,
    '22023', 'FORUM_TAG_LIMIT', 'six tags are refused');
SELECT throws_ok(
    $q$SELECT public.create_forum_post('f0f00000-0000-0000-0000-000000000001', 'moderated',
         ARRAY['f0f0a000-0000-0000-0000-000000000002']::uuid[],
         '{"content": [{"type": "text", "text": "x"}]}')$q$,
    '42501', 'FORUM_TAG_MODERATED', 'a member cannot apply a moderated tag');
SELECT throws_ok(
    $q$SELECT public.create_forum_post('f0f00000-0000-0000-0000-000000000001', 'unknown',
         ARRAY['66666666-0000-0000-0000-000000000006']::uuid[],
         '{"content": [{"type": "text", "text": "x"}]}')$q$,
    '22023', 'FORUM_TAG_UNKNOWN', 'a tag of no forum is refused');
SELECT throws_ok(
    $q$SELECT public.create_forum_post('66666666-0000-0000-0000-000000000006', 'not a forum', '{}',
         '{"content": [{"type": "text", "text": "x"}]}')$q$,
    '22023', NULL, 'a text channel takes no post');
SELECT throws_ok(
    $q$INSERT INTO public.messages (channel_id, user_id, content)
       VALUES ('f0f00000-0000-0000-0000-000000000001', '22222222-0000-0000-0000-000000000002',
               '[{"type": "text", "text": "top level"}]')$q$,
    '42501', NULL, 'a client sends no message outside a post');
SELECT throws_ok(
    $q$SELECT public.forum_post_open('f0f00000-0000-0000-0000-000000000001', 'direct', '{}')$q$,
    '42501', NULL, 'forum_post_open alone opens no post');
SELECT throws_ok(
    $q$SELECT public.create_channel_thread('f0f00000-0000-0000-0000-000000000001', 'side thread')$q$,
    '42501', NULL, 'create_channel_thread opens no thread in a forum');
SELECT throws_ok(
    $q$INSERT INTO public.threads (channel_id, parent_message_id, name, created_by)
       SELECT channel_id, parent_message_id, 'by hand', '22222222-0000-0000-0000-000000000002'
         FROM public.threads WHERE id = current_setting('t.post')::uuid$q$,
    '42501', NULL, 'a client inserts no thread into a forum');

-- A starter the message checks refuse takes its post with it.
SELECT throws_ok(
    $q$SELECT public.create_forum_post('f0f00000-0000-0000-0000-000000000001', 'refused starter', '{}',
         '{"content": [{"type": "system", "text": "x"}]}'::jsonb)$q$,
    '42501', NULL, 'a starter with a system part is refused');

SELECT tests.clear_authentication();
SELECT is(
    (SELECT count(*)::int FROM public.threads
      WHERE channel_id = 'f0f00000-0000-0000-0000-000000000001' AND name = 'refused starter'),
    0, 'and leaves no post');
SELECT is(
    (SELECT count(*)::int FROM public.messages
      WHERE channel_id = 'f0f00000-0000-0000-0000-000000000001' AND metadata ->> 'thread_name' = 'refused starter'),
    0, 'and no notice');

UPDATE public.forum_settings SET require_tag = true WHERE channel_id = 'f0f00000-0000-0000-0000-000000000001';
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT throws_ok(
    $q$SELECT public.create_forum_post('f0f00000-0000-0000-0000-000000000001', 'untagged', '{}',
         '{"content": [{"type": "text", "text": "x"}]}')$q$,
    '22023', 'FORUM_TAG_REQUIRED', 'a forum that requires a tag refuses an untagged post');
SELECT tests.clear_authentication();
UPDATE public.forum_settings SET require_tag = false WHERE channel_id = 'f0f00000-0000-0000-0000-000000000001';

SELECT tests.authenticate_as('cccccccc-0000-0000-0000-000000000003');
SELECT throws_ok(
    $q$SELECT public.create_forum_post('f0f00000-0000-0000-0000-000000000001', 'outsider', '{}',
         '{"content": [{"type": "text", "text": "x"}]}')$q$,
    'P0002', NULL, 'a non-member cannot see the forum');
SELECT is(
    (SELECT count(*)::int FROM public.list_forum_posts('f0f00000-0000-0000-0000-000000000001')),
    0, 'and lists nothing');

-- A second post, by alice, untagged.
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok(
    $q$SELECT set_config('t.post2', (public.create_forum_post(
         'f0f00000-0000-0000-0000-000000000001', 'Release notes', '{}',
         '{"content": [{"type": "text", "text": "What shipped this week"}]}'::jsonb) ->> 'thread_id'), true)$q$,
    'the owner opens a second post');

-- ---------------------------------------------------------------------------
-- Replying and locks
-- ---------------------------------------------------------------------------

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(public.channel_send_permission(NULL, '22222222-0000-0000-0000-000000000002'),
          'SEND_MESSAGES', 'a top-level message needs SEND_MESSAGES');
SELECT is(public.channel_send_permission(current_setting('t.post')::uuid, '22222222-0000-0000-0000-000000000002'),
          'SEND_MESSAGES_IN_THREADS', 'a reply needs SEND_MESSAGES_IN_THREADS');
SELECT lives_ok(
    $q$INSERT INTO public.messages (channel_id, thread_id, user_id, content)
       VALUES ('f0f00000-0000-0000-0000-000000000001', current_setting('t.post')::uuid,
               '22222222-0000-0000-0000-000000000002', '[{"type": "text", "text": "found it"}]')$q$,
    'a member replies in a post');

SELECT throws_ok(
    $q$UPDATE public.threads SET locked = true WHERE id = current_setting('t.post')::uuid$q$,
    '42501', NULL, 'the author cannot lock the post');
SELECT lives_ok(
    $q$UPDATE public.threads SET name = 'How do I export a file?' WHERE id = current_setting('t.post')::uuid$q$,
    'the author renames the post');
SELECT lives_ok(
    $q$UPDATE public.threads SET archived = true, archived_at = now() WHERE id = current_setting('t.post')::uuid$q$,
    'the author closes the post');
SELECT lives_ok(
    $q$UPDATE public.threads SET archived = false, archived_at = NULL WHERE id = current_setting('t.post')::uuid$q$,
    'and reopens it');

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok(
    $q$UPDATE public.threads SET locked = true WHERE id = current_setting('t.post')::uuid$q$,
    'MANAGE_THREADS locks the post');

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(public.channel_send_permission(current_setting('t.post')::uuid, '22222222-0000-0000-0000-000000000002'),
          'MANAGE_THREADS', 'a message in a locked thread needs MANAGE_THREADS');
SELECT throws_ok(
    $q$INSERT INTO public.messages (channel_id, thread_id, user_id, content)
       VALUES ('f0f00000-0000-0000-0000-000000000001', current_setting('t.post')::uuid,
               '22222222-0000-0000-0000-000000000002', '[{"type": "text", "text": "still here"}]')$q$,
    '42501', NULL, 'a member cannot reply in a locked post');
SELECT throws_ok(
    $q$UPDATE public.threads SET name = 'renamed while locked' WHERE id = current_setting('t.post')::uuid$q$,
    '42501', NULL, 'nor rename it');
SELECT throws_ok(
    $q$SELECT public.set_forum_post_tags(current_setting('t.post')::uuid, ARRAY['f0f0a000-0000-0000-0000-000000000001']::uuid[])$q$,
    '42501', NULL, 'nor change its tags');

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok(
    $q$INSERT INTO public.messages (channel_id, thread_id, user_id, content)
       VALUES ('f0f00000-0000-0000-0000-000000000001', current_setting('t.post')::uuid,
               '11111111-0000-0000-0000-000000000001', '[{"type": "text", "text": "locked, see the docs"}]')$q$,
    'MANAGE_THREADS replies in a locked post');
SELECT lives_ok(
    $q$UPDATE public.threads SET locked = false WHERE id = current_setting('t.post')::uuid$q$,
    'and unlocks it');

-- ---------------------------------------------------------------------------
-- Tags of a post
-- ---------------------------------------------------------------------------

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(
    public.set_forum_post_tags(current_setting('t.post')::uuid, ARRAY['f0f0a000-0000-0000-0000-000000000004']::uuid[]),
    ARRAY['f0f0a000-0000-0000-0000-000000000004']::uuid[], 'the author changes the post''s tags');
SELECT throws_ok(
    $q$SELECT public.set_forum_post_tags(current_setting('t.post')::uuid,
         ARRAY['f0f0a000-0000-0000-0000-000000000004', 'f0f0a000-0000-0000-0000-000000000002']::uuid[])$q$,
    '42501', 'FORUM_TAG_MODERATED', 'but cannot add a moderated tag');
SELECT throws_ok(
    $q$SELECT public.set_forum_post_tags(current_setting('t.post2')::uuid, ARRAY['f0f0a000-0000-0000-0000-000000000004']::uuid[])$q$,
    '42501', NULL, 'nor tag another member''s post');

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT is(
    public.set_forum_post_tags(current_setting('t.post')::uuid,
        ARRAY['f0f0a000-0000-0000-0000-000000000004', 'f0f0a000-0000-0000-0000-000000000002']::uuid[]),
    ARRAY['f0f0a000-0000-0000-0000-000000000004', 'f0f0a000-0000-0000-0000-000000000002']::uuid[],
    'MANAGE_THREADS applies the moderated tag');

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT throws_ok(
    $q$SELECT public.set_forum_post_tags(current_setting('t.post')::uuid, ARRAY['f0f0a000-0000-0000-0000-000000000004']::uuid[])$q$,
    '42501', 'FORUM_TAG_MODERATED', 'the author cannot remove it');

-- ---------------------------------------------------------------------------
-- Pins and the list
-- ---------------------------------------------------------------------------

SELECT throws_ok(
    $q$SELECT public.set_forum_post_pinned(current_setting('t.post')::uuid, true)$q$,
    '42501', NULL, 'a member cannot pin');

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok(
    $q$SELECT public.set_forum_post_pinned(current_setting('t.post')::uuid, true);
       SELECT public.set_forum_post_pinned(current_setting('t.post2')::uuid, true)$q$,
    'MANAGE_THREADS pins one post, then another');
SELECT is(
    (SELECT array_agg(id ORDER BY id) FROM public.threads
      WHERE channel_id = 'f0f00000-0000-0000-0000-000000000001' AND pinned),
    ARRAY[current_setting('t.post2')::uuid], 'one post stays pinned');

SELECT tests.clear_authentication();
-- One transaction gives every row the same now(); the replies come after the starter.
UPDATE public.messages SET created_at = now() + interval '1 minute'
 WHERE thread_id = current_setting('t.post')::uuid AND content -> 0 ->> 'text' <> 'Where is the export button';
INSERT INTO public.reactions (message_id, user_id, custom_emoji_content, channel_id)
SELECT m.id, '22222222-0000-0000-0000-000000000002', '👍', m.channel_id
  FROM public.messages m WHERE m.thread_id = current_setting('t.post')::uuid
 ORDER BY m.created_at LIMIT 1;

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(
    (SELECT array_agg(name ORDER BY ord)
       FROM public.list_forum_posts('f0f00000-0000-0000-0000-000000000001') WITH ORDINALITY AS l(id, channel_id, name, created_by, created_at, archived, locked, pinned, applied_tags, message_count, member_count, last_message_at, sort_at, is_member, starter, reaction_count, reacted, auto_archived, last_read_at, ord)),
    ARRAY['Release notes', 'How do I export a file?'],
    'the pinned post comes first');
SELECT is(
    (SELECT array_agg(name) FROM public.list_forum_posts('f0f00000-0000-0000-0000-000000000001',
        p_tag_ids => ARRAY['f0f0a000-0000-0000-0000-000000000002', 'f0f0a000-0000-0000-0000-000000000005']::uuid[])),
    ARRAY['How do I export a file?'], 'a tag filter matches posts with any of the tags');
SELECT is(
    (SELECT array_agg(name) FROM public.list_forum_posts('f0f00000-0000-0000-0000-000000000001', p_query => 'EXPORT BUTTON')),
    ARRAY['How do I export a file?'], 'search matches the starter''s text');
SELECT is(
    (SELECT array_agg(name) FROM public.list_forum_posts('f0f00000-0000-0000-0000-000000000001', p_query => 'release')),
    ARRAY['Release notes'], 'search matches the title');
SELECT is(
    (SELECT (starter -> 'content' -> 0 ->> 'text') || ' ' || reaction_count || ' ' || reacted::text
       FROM public.list_forum_posts('f0f00000-0000-0000-0000-000000000001')
      WHERE id = current_setting('t.post')::uuid),
    'Where is the export button 1 true', 'a post carries its starter and default reaction count');
-- Both posts share one now(); a cursor past both leaves the pin rule alone to decide.
SELECT is(
    (SELECT array_agg(name) FROM public.list_forum_posts('f0f00000-0000-0000-0000-000000000001',
        p_before_at => now() + interval '1 hour')),
    ARRAY['How do I export a file?'], 'a later page leaves the pinned post out');

-- ---------------------------------------------------------------------------
-- Forum settings and tags
-- ---------------------------------------------------------------------------

SELECT throws_ok(
    $q$SELECT public.save_forum_tags('f0f00000-0000-0000-0000-000000000001', '[]')$q$,
    '42501', NULL, 'a member cannot edit the forum''s tags');
SELECT throws_ok(
    $q$SELECT public.update_forum_settings('f0f00000-0000-0000-0000-000000000001', 'creation', 'gallery', false)$q$,
    '42501', NULL, 'nor its settings');

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT is(
    (SELECT array_agg(name ORDER BY position) FROM public.save_forum_tags('f0f00000-0000-0000-0000-000000000001',
        '[{"id": "f0f0a000-0000-0000-0000-000000000002", "name": "solved", "moderated": true},
          {"name": "new one", "emoji": "✨"},
          {"id": "f0f0a000-0000-0000-0000-000000000001", "name": "question"}]',
        ARRAY['f0f0a000-0000-0000-0000-000000000003', 'f0f0a000-0000-0000-0000-000000000004',
              'f0f0a000-0000-0000-0000-000000000005', 'f0f0a000-0000-0000-0000-000000000006']::uuid[])),
    ARRAY['solved', 'new one', 'question'], 'the manager saves the tag list in order and removes four tags');
SELECT is(
    (SELECT applied_tags FROM public.threads WHERE id = current_setting('t.post')::uuid),
    ARRAY['f0f0a000-0000-0000-0000-000000000002']::uuid[], 'a deleted tag leaves the posts');
SELECT throws_ok(
    $q$SELECT public.save_forum_tags('f0f00000-0000-0000-0000-000000000001',
         '[{"name": "Same"}, {"name": "same"}]')$q$,
    '22023', 'FORUM_TAG_DUPLICATE', 'two tags of one name are refused');
SELECT throws_ok(
    $q$SELECT public.save_forum_tags('f0f00000-0000-0000-0000-000000000001',
         (SELECT jsonb_agg(jsonb_build_object('name', 't' || g)) FROM generate_series(1, 21) g))$q$,
    '22023', 'FORUM_TAGS_LIMIT', 'a 21st tag is refused');
-- Custom emoji: the forum's own server's only.
SELECT is(
    (SELECT emoji_id FROM public.save_forum_tags('f0f00000-0000-0000-0000-000000000001',
        '[{"id": "f0f0a000-0000-0000-0000-000000000001", "name": "question",
           "emoji_id": "f0f0e000-0000-0000-0000-000000000001"}]') WHERE name = 'question'),
    'f0f0e000-0000-0000-0000-000000000001'::uuid, 'a tag takes an emoji of the server');
SELECT throws_ok(
    $q$SELECT public.save_forum_tags('f0f00000-0000-0000-0000-000000000001',
         '[{"id": "f0f0a000-0000-0000-0000-000000000001", "name": "question",
            "emoji_id": "f0f0e000-0000-0000-0000-000000000002"}]')$q$,
    '22023', 'FORUM_EMOJI_UNKNOWN', 'and refuses another server''s');
SELECT throws_ok(
    $q$SELECT public.update_forum_settings('f0f00000-0000-0000-0000-000000000001', 'creation', 'gallery', true,
         NULL, 'f0f0e000-0000-0000-0000-000000000002')$q$,
    '22023', 'FORUM_EMOJI_UNKNOWN', 'as the default reaction does');
SELECT is(
    (SELECT default_sort || '/' || default_layout || '/' || COALESCE(default_reaction_emoji, '-')
       FROM public.update_forum_settings('f0f00000-0000-0000-0000-000000000001', 'creation', 'gallery', true, '🔥')),
    'creation/gallery/🔥', 'the manager saves the settings');

SELECT tests.clear_authentication();

-- A thread of a text channel carries no tags and no pin.
UPDATE public.threads SET applied_tags = ARRAY['f0f0a000-0000-0000-0000-000000000002']::uuid[], pinned = true
 WHERE channel_id = '66666666-0000-0000-0000-000000000006';
SELECT is(
    (SELECT count(*)::int FROM public.threads
      WHERE channel_id = '66666666-0000-0000-0000-000000000006' AND (pinned OR cardinality(applied_tags) > 0)),
    0, 'threads outside forums carry no tags or pin');

SELECT * FROM finish();
ROLLBACK;
