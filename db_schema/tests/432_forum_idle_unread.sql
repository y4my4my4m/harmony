-- Idle threads, the forum list and unread state for forums after 20261212100003_forum_idle_unread.sql
-- and the list of 20261203100002_forum_bot_posts.sql.
--
-- Fixture server_1: alice owns it, bob is a member, mallory is not. Added: a forum, and bridge432
-- running a Discord bridge that pairs it, installed with manage_channels.

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(59);

INSERT INTO public.channels (id, server_id, name, type)
VALUES ('f4320000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'help', 15);
INSERT INTO public.forum_tags (id, channel_id, name, position) VALUES
    ('f432a000-0000-0000-0000-000000000001', 'f4320000-0000-0000-0000-000000000001', 'question', 0);

INSERT INTO public.bots (id, username, display_name, owner_id, is_public) VALUES
  ('f432b000-0000-0000-0000-000000000001', 'bridge432', 'Bridge', '11111111-0000-0000-0000-000000000001', false);
INSERT INTO public.bot_server_permissions (bot_id, server_id, installed_by, is_active, read_messages, send_messages, manage_channels)
VALUES ('f432b000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', '11111111-0000-0000-0000-000000000001', true, true, true, true);
INSERT INTO public.discord_bridges (id, server_id, mode, bot_id, discord_guild_id, created_by)
VALUES ('f432d000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'self',
        'f432b000-0000-0000-0000-000000000001', '900000000000000432', '11111111-0000-0000-0000-000000000001');
INSERT INTO public.discord_bridge_channels (bridge_id, harmony_channel_id, discord_channel_id) VALUES
    ('f432d000-0000-0000-0000-000000000001', 'f4320000-0000-0000-0000-000000000001', '4320000000000000001');

-- Thread ids are kept as settings t432.<key>: a client role reads them without the temp schema.
CREATE FUNCTION pg_temp.keep(p_key text, p_id uuid) RETURNS void LANGUAGE sql AS $fn$
  SELECT set_config('t432.' || p_key, p_id::text, true)
$fn$;
CREATE FUNCTION pg_temp.v(p_key text) RETURNS uuid LANGUAGE sql STABLE AS $fn$
  SELECT current_setting('t432.' || p_key)::uuid
$fn$;
-- Opens a post as the account with auth id p_auth.
CREATE FUNCTION pg_temp.post(p_auth uuid, p_title text, p_tags uuid[] DEFAULT '{}') RETURNS uuid
LANGUAGE plpgsql AS $fn$
DECLARE
    v_id uuid;
BEGIN
    PERFORM tests.authenticate_as(p_auth);
    v_id := (public.create_forum_post('f4320000-0000-0000-0000-000000000001', p_title, p_tags,
               jsonb_build_object('content', jsonb_build_array(jsonb_build_object('type', 'text', 'text', 'Body of ' || p_title)))) ->> 'thread_id')::uuid;
    PERFORM tests.clear_authentication();
    RETURN v_id;
END;
$fn$;
-- Names of the forum's posts as the account with auth id p_auth lists them.
CREATE FUNCTION pg_temp.names(p_auth uuid, p_archived boolean DEFAULT false, p_sort text DEFAULT 'activity',
                              p_tags uuid[] DEFAULT NULL, p_query text DEFAULT NULL) RETURNS text[]
LANGUAGE plpgsql AS $fn$
DECLARE
    v_names text[];
BEGIN
    PERFORM tests.authenticate_as(p_auth);
    SELECT array_agg(l.name ORDER BY l.ord) INTO v_names
      FROM public.list_forum_posts('f4320000-0000-0000-0000-000000000001', p_sort, p_tags, p_query, p_archived)
           WITH ORDINALITY AS l(id, channel_id, name, created_by, created_at, archived, locked, pinned, applied_tags,
                                message_count, member_count, last_message_at, sort_at, is_member, starter,
                                reaction_count, reacted, auto_archived, last_read_at, ord);
    PERFORM tests.clear_authentication();
    RETURN COALESCE(v_names, '{}');
END;
$fn$;
-- Last activity and last state change p_ago in the past, the thread's creation before them. Only
-- stamp_thread_state_change writes state_changed_at, so its trigger is off for the write.
CREATE FUNCTION pg_temp.age(p_thread uuid, p_ago interval) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
    ALTER TABLE public.threads DISABLE TRIGGER zz_threads_state_changed;
    UPDATE public.threads
       SET last_message_at = now() - p_ago,
           created_at = LEAST(created_at, now() - p_ago - interval '1 hour'),
           state_changed_at = CASE WHEN state_changed_at IS NOT NULL THEN now() - p_ago END
     WHERE id = p_thread;
    ALTER TABLE public.threads ENABLE TRIGGER zz_threads_state_changed;
END;
$fn$;
CREATE FUNCTION pg_temp.state(p_thread uuid) RETURNS text LANGUAGE sql STABLE AS $fn$
  SELECT CASE WHEN archived THEN 'closed' ELSE 'open' END
         || CASE WHEN auto_archived THEN '/idle' ELSE '' END
         || CASE WHEN locked THEN '/locked' ELSE '' END
    FROM public.threads WHERE id = p_thread
$fn$;

-- ---------------------------------------------------------------------------
-- A forum's unread state
-- ---------------------------------------------------------------------------

SELECT pg_temp.keep('old', pg_temp.post('bbbbbbbb-0000-0000-0000-000000000002', 'Old question'));

SELECT is(
    (SELECT message_seq FROM public.message_heads WHERE channel_id = 'f4320000-0000-0000-0000-000000000001'),
    1::bigint, 'a new post counts once toward the forum');
SELECT is(
    (SELECT last_message_id FROM public.message_heads WHERE channel_id = 'f4320000-0000-0000-0000-000000000001'),
    (SELECT parent_message_id FROM public.threads WHERE id = pg_temp.v('old')),
    'the forum''s last message is the post''s notice');

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT is(
    (SELECT unread_messages FROM public.get_unread_counts() WHERE channel_id = 'f4320000-0000-0000-0000-000000000001'),
    1, 'a member sees the forum unread after another member''s post');
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(
    (SELECT count(*)::int FROM public.get_unread_counts() WHERE channel_id = 'f4320000-0000-0000-0000-000000000001'),
    0, 'the author does not');
SELECT tests.clear_authentication();
SELECT is(
    (SELECT count(*)::int FROM realtime.messages m
      WHERE m.topic = 'user:11111111-0000-0000-0000-000000000001' AND m.payload ->> 'type' = 'unread:change'
        AND m.payload #>> '{count,channel_id}' = 'f4320000-0000-0000-0000-000000000001'),
    1, 'the member''s sessions hear the forum went unread');

-- A reply in the post.
INSERT INTO public.messages (channel_id, thread_id, user_id, content, created_at)
VALUES ('f4320000-0000-0000-0000-000000000001', pg_temp.v('old'), '22222222-0000-0000-0000-000000000002',
        '[{"type": "text", "text": "any idea?"}]', now() + interval '1 minute');
SELECT is(
    (SELECT message_seq FROM public.message_heads WHERE channel_id = 'f4320000-0000-0000-0000-000000000001'),
    1::bigint, 'a reply in a post does not count toward the forum');

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok(
    $q$SELECT public.mark_channel_as_read('f4320000-0000-0000-0000-000000000001')$q$,
    'opening the forum marks it read');
SELECT is(
    (SELECT count(*)::int FROM public.get_unread_counts() WHERE channel_id = 'f4320000-0000-0000-0000-000000000001'),
    0, 'and it is no longer unread');
SELECT tests.clear_authentication();

SELECT pg_temp.keep('pin', pg_temp.post('bbbbbbbb-0000-0000-0000-000000000002', 'Read me first',
                                        ARRAY['f432a000-0000-0000-0000-000000000001']::uuid[]));
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT is(
    (SELECT unread_messages FROM public.get_unread_counts() WHERE channel_id = 'f4320000-0000-0000-0000-000000000001'),
    1, 'a post opened since counts again');
SELECT tests.clear_authentication();

-- Outside a forum, and under the history-import flag, a thread counts toward nothing.
SELECT set_config('t432.general_seq', (SELECT COALESCE(sum(message_seq), 0)::text FROM public.message_heads
                                         WHERE channel_id = '66666666-0000-0000-0000-000000000006'), true);
SELECT pg_temp.keep('text', public.bot_create_thread('f432b000-0000-0000-0000-000000000001',
                                                     '66666666-0000-0000-0000-000000000006', 'Text thread'));
SELECT is(
    (SELECT COALESCE(sum(message_seq), 0)::text FROM public.message_heads WHERE channel_id = '66666666-0000-0000-0000-000000000006'),
    current_setting('t432.general_seq'), 'a thread of a text channel does not count toward its channel');
-- No statement of this session has set harmony.history_import yet.
UPDATE public.threads SET archived = true WHERE id = pg_temp.v('text');
SELECT is(pg_temp.state(pg_temp.v('text')), 'closed',
    'a close by a writer that is no client is recorded in a session without the history-import setting');
UPDATE public.threads SET archived = false, archived_at = NULL WHERE id = pg_temp.v('text');
SELECT set_config('harmony.history_import', 'true', true);
INSERT INTO public.messages (id, channel_id, content, is_system, metadata)
VALUES ('f432e000-0000-0000-0000-000000000001', 'f4320000-0000-0000-0000-000000000001',
        '[{"type": "text", "text": "started a thread"}]', true, '{"type": "thread_created", "standalone": true}');
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_at, archived, archived_at)
VALUES ('f432e000-0000-0000-0000-000000000002', 'f4320000-0000-0000-0000-000000000001',
        'f432e000-0000-0000-0000-000000000001', 'Imported and archived', now() - interval '40 days', true, now() - interval '30 days'),
       ('f432e000-0000-0000-0000-000000000003', 'f4320000-0000-0000-0000-000000000001',
        'f432e000-0000-0000-0000-000000000001', 'Imported and locked', now() - interval '40 days', true, now() - interval '30 days');
UPDATE public.threads SET locked = true WHERE id = 'f432e000-0000-0000-0000-000000000003';
SELECT set_config('harmony.history_import', '', true);
SELECT is(
    (SELECT message_seq FROM public.message_heads WHERE channel_id = 'f4320000-0000-0000-0000-000000000001'),
    2::bigint, 'an imported post does not count toward the forum');
SELECT is(pg_temp.state('f432e000-0000-0000-0000-000000000002'), 'closed/idle',
    'a post imported archived reads as idle, as Discord lists it');
SELECT is(pg_temp.state('f432e000-0000-0000-0000-000000000003'), 'closed/locked',
    'a post imported locked reads as closed');

-- ---------------------------------------------------------------------------
-- A post's read marker
-- ---------------------------------------------------------------------------

CREATE FUNCTION pg_temp.unread(p_auth uuid, p_thread uuid) RETURNS boolean LANGUAGE plpgsql AS $fn$
DECLARE
    v_unread boolean;
BEGIN
    PERFORM tests.authenticate_as(p_auth);
    SELECT l.last_message_at > l.last_read_at INTO v_unread
      FROM public.list_forum_posts('f4320000-0000-0000-0000-000000000001') l WHERE l.id = p_thread;
    PERFORM tests.clear_authentication();
    RETURN v_unread;
END;
$fn$;

SELECT is(pg_temp.unread('aaaaaaaa-0000-0000-0000-000000000001', pg_temp.v('old')), true,
    'a post with a message since the member joined is unread');
SELECT is(pg_temp.unread('bbbbbbbb-0000-0000-0000-000000000002', pg_temp.v('old')), false,
    'the author of its last message has read it');

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT is(
    (SELECT public.mark_thread_as_read(current_setting('t432.old')::uuid)),
    (SELECT last_message_at FROM public.threads WHERE id = current_setting('t432.old')::uuid),
    'the marker is no earlier than the post''s last message');
SELECT tests.clear_authentication();
SELECT is(pg_temp.unread('aaaaaaaa-0000-0000-0000-000000000001', pg_temp.v('old')), false,
    'opening the post marks it read');
SELECT is(
    (SELECT m.payload - 'last_read_at' - 'id' FROM realtime.messages m
      WHERE m.topic = 'user:11111111-0000-0000-0000-000000000001' AND m.payload ->> 'type' = 'thread:read'),
    jsonb_build_object('type', 'thread:read', 'thread_id', pg_temp.v('old'),
                       'channel_id', 'f4320000-0000-0000-0000-000000000001'),
    'and tells the reader''s sessions');

INSERT INTO public.messages (channel_id, thread_id, user_id, content, created_at)
VALUES ('f4320000-0000-0000-0000-000000000001', pg_temp.v('old'), '22222222-0000-0000-0000-000000000002',
        '[{"type": "text", "text": "bump"}]', now() + interval '2 minutes');
SELECT is(pg_temp.unread('aaaaaaaa-0000-0000-0000-000000000001', pg_temp.v('old')), true,
    'a later reply makes it unread again');

SELECT tests.authenticate_as('cccccccc-0000-0000-0000-000000000003');
SELECT is((SELECT public.mark_thread_as_read(current_setting('t432.old')::uuid)), NULL,
    'an account that cannot view the forum marks nothing');
SELECT tests.clear_authentication();
SELECT is(
    (SELECT count(*)::int FROM public.thread_read_state WHERE thread_id = pg_temp.v('old')),
    1, 'and leaves no marker');
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is((SELECT count(*)::int FROM public.thread_read_state), 0, 'a marker is its owner''s to read');
SELECT throws_ok(
    $q$INSERT INTO public.thread_read_state (user_id, thread_id)
       VALUES ('22222222-0000-0000-0000-000000000002', current_setting('t432.old')::uuid)$q$,
    '42501', NULL, 'and only mark_thread_as_read writes one');
SELECT tests.clear_authentication();

-- ---------------------------------------------------------------------------
-- The idle sweep
-- ---------------------------------------------------------------------------
-- auto_archive_threads sweeps at most once a minute (thread_idle_sweep): each sweep here clears
-- the stamp of the one before.

SELECT pg_temp.keep('new', pg_temp.post('aaaaaaaa-0000-0000-0000-000000000001', 'New question'));
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT public.set_forum_post_pinned(current_setting('t432.pin')::uuid, true);
SELECT tests.clear_authentication();
INSERT INTO public.messages (channel_id, thread_id, user_id, content)
VALUES ('66666666-0000-0000-0000-000000000006', pg_temp.v('text'), '22222222-0000-0000-0000-000000000002',
        '[{"type": "text", "text": "in a text channel"}]');

SELECT pg_temp.age(pg_temp.v('old'), interval '2 days');
SELECT pg_temp.age(pg_temp.v('pin'), interval '2 days');
SELECT pg_temp.age(pg_temp.v('text'), interval '2 days');
DELETE FROM public.thread_idle_sweep;
SELECT public.auto_archive_threads();

SELECT is(pg_temp.state(pg_temp.v('old')), 'closed/idle', 'the sweep closes a post idle past its duration and marks it');
SELECT is(pg_temp.state(pg_temp.v('pin')), 'open', 'it never closes the pinned post');
SELECT is(pg_temp.state(pg_temp.v('new')), 'open', 'nor a post with a recent message');
SELECT is(pg_temp.state(pg_temp.v('text')), 'closed/idle', 'a text channel''s idle thread is closed and marked too');

SELECT is(pg_temp.names('bbbbbbbb-0000-0000-0000-000000000002'),
    ARRAY['Read me first', 'New question', 'Old question', 'Imported and archived'],
    'the list keeps an idle post among the open ones, in activity order after the pinned post');
SELECT is(pg_temp.names('bbbbbbbb-0000-0000-0000-000000000002', true), ARRAY['Imported and locked'],
    'Closed holds only what a person closed or locked');

-- A reply reopens.
INSERT INTO public.messages (channel_id, thread_id, user_id, content, created_at)
VALUES ('f4320000-0000-0000-0000-000000000001', pg_temp.v('old'), '11111111-0000-0000-0000-000000000001',
        '[{"type": "text", "text": "found it"}]', now() + interval '3 minutes');
SELECT is(pg_temp.state(pg_temp.v('old')), 'open', 'a reply reopens an idle post and clears the mark');
SELECT is(pg_temp.names('bbbbbbbb-0000-0000-0000-000000000002'),
    ARRAY['Read me first', 'Old question', 'New question', 'Imported and archived'],
    'and moves it up');

-- A person's close.
SELECT pg_temp.age(pg_temp.v('old'), interval '2 days');
DELETE FROM public.thread_idle_sweep;
SELECT public.auto_archive_threads();
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT throws_ok(
    $q$UPDATE public.threads SET auto_archived = false WHERE id = current_setting('t432.old')::uuid$q$,
    '42501', NULL, 'a client does not write the mark');
SELECT lives_ok(
    $q$UPDATE public.threads SET archived = true, archived_at = clock_timestamp() WHERE id = current_setting('t432.old')::uuid$q$,
    'a moderator closes an idle post');
SELECT tests.clear_authentication();
SELECT is(pg_temp.state(pg_temp.v('old')), 'closed', 'which makes it a person''s close');
SELECT is(pg_temp.names('bbbbbbbb-0000-0000-0000-000000000002', true), ARRAY['Old question', 'Imported and locked'],
    'so the post moves under Closed');
SELECT is(pg_temp.names('bbbbbbbb-0000-0000-0000-000000000002'),
    ARRAY['Read me first', 'New question', 'Imported and archived'],
    'and leaves the open list');

-- Reopened: the idle clock restarts, whoever reopens.
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
UPDATE public.threads SET archived = false, archived_at = NULL WHERE id = current_setting('t432.old')::uuid;
SELECT tests.clear_authentication();
DELETE FROM public.thread_idle_sweep;
SELECT public.auto_archive_threads();
SELECT is(pg_temp.state(pg_temp.v('old')), 'open', 'a post a person reopened stays open though its last message is old');

SELECT pg_temp.keep('bridged', public.bot_create_thread('f432b000-0000-0000-0000-000000000001',
    'f4320000-0000-0000-0000-000000000001', 'Bridged post', p_discord_thread_id => '4320000000000000011'));
INSERT INTO public.messages (channel_id, thread_id, bot_id, content)
VALUES ('f4320000-0000-0000-0000-000000000001', pg_temp.v('bridged'), 'f432b000-0000-0000-0000-000000000001',
        '[{"type": "text", "text": "from Discord"}]');
SELECT pg_temp.age(pg_temp.v('bridged'), interval '2 days');
DELETE FROM public.thread_idle_sweep;
SELECT public.auto_archive_threads();
SELECT is(pg_temp.state(pg_temp.v('bridged')), 'closed/idle', 'a bridged post idles out');
SELECT public.bot_update_thread('f432b000-0000-0000-0000-000000000001', pg_temp.v('bridged'), '{"archived": false}');
DELETE FROM public.thread_idle_sweep;
SELECT public.auto_archive_threads();
SELECT is(pg_temp.state(pg_temp.v('bridged')), 'open', 'and stays open once its bridge reopens it');

-- Closes that state no cause.
SELECT public.bot_update_thread('f432b000-0000-0000-0000-000000000001', pg_temp.v('bridged'), '{"archived": true}');
SELECT is(pg_temp.state(pg_temp.v('bridged')), 'closed', 'a bridge''s close of an active post is a person''s close');
SELECT public.bot_update_thread('f432b000-0000-0000-0000-000000000001', pg_temp.v('bridged'), '{"archived": false}');
SELECT pg_temp.age(pg_temp.v('bridged'), interval '2 days');
UPDATE public.threads SET archived = true WHERE id = pg_temp.v('bridged');
SELECT is(pg_temp.state(pg_temp.v('bridged')), 'closed/idle',
    'a relayed close of a post already past its idle window reads as idle');
UPDATE public.threads SET auto_archived = false WHERE id = pg_temp.v('bridged');
SELECT is(pg_temp.state(pg_temp.v('bridged')), 'closed', 'a writer that is not a client states the cause');
UPDATE public.threads SET auto_archived = true WHERE id = pg_temp.v('new');
SELECT is(pg_temp.state(pg_temp.v('new')), 'open', 'an open post carries no mark');

-- A lock.
SELECT pg_temp.age(pg_temp.v('new'), interval '2 days');
DELETE FROM public.thread_idle_sweep;
SELECT public.auto_archive_threads();
SELECT is(pg_temp.state(pg_temp.v('new')), 'closed/idle', 'the post idles out');
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
UPDATE public.threads SET locked = true, archived = true, archived_at = clock_timestamp()
 WHERE id = current_setting('t432.new')::uuid;
SELECT tests.clear_authentication();
SELECT is(pg_temp.state(pg_temp.v('new')), 'closed/locked', 'locking an idle post makes it a person''s close');
UPDATE public.threads SET archived = false, archived_at = NULL WHERE id = pg_temp.v('new');
SELECT pg_temp.age(pg_temp.v('new'), interval '9 days');
DELETE FROM public.thread_idle_sweep;
SELECT public.auto_archive_threads();
SELECT is(pg_temp.state(pg_temp.v('new')), 'open/locked', 'the sweep leaves a locked thread alone');

-- The pinned post, closed by a person.
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
UPDATE public.threads SET archived = true, archived_at = clock_timestamp() WHERE id = current_setting('t432.pin')::uuid;
SELECT tests.clear_authentication();
SELECT is((pg_temp.names('bbbbbbbb-0000-0000-0000-000000000002'))[1], 'Read me first',
    'the pinned post stays first in the list when a person closed it');
SELECT ok(NOT 'Read me first' = ANY (pg_temp.names('bbbbbbbb-0000-0000-0000-000000000002', true)),
    'and is not listed again under Closed');
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
UPDATE public.threads SET archived = false, archived_at = NULL WHERE id = current_setting('t432.pin')::uuid;
SELECT tests.clear_authentication();

-- ---------------------------------------------------------------------------
-- Pages
-- ---------------------------------------------------------------------------

-- Twelve more posts a minute apart, created and last active at different times.
SELECT set_config('harmony.history_import', 'true', true);
INSERT INTO public.messages (id, channel_id, content, is_system, metadata)
VALUES ('f432e000-0000-0000-0000-0000000000aa', 'f4320000-0000-0000-0000-000000000001',
        '[{"type": "text", "text": "started a thread"}]', true, '{"type": "thread_created", "standalone": true}');
INSERT INTO public.threads (channel_id, parent_message_id, name, created_at, last_message_at, applied_tags, federation_status)
SELECT 'f4320000-0000-0000-0000-000000000001', 'f432e000-0000-0000-0000-0000000000aa', 'Page ' || lpad(i::text, 2, '0'),
       now() - make_interval(days => 60, mins => i), now() - make_interval(days => 50, mins => 13 - i),
       CASE WHEN i % 4 = 0 THEN ARRAY['f432a000-0000-0000-0000-000000000001']::uuid[] ELSE '{}' END, 'skipped'
  FROM generate_series(1, 12) i;
SELECT set_config('harmony.history_import', '', true);

CREATE FUNCTION pg_temp.walk(p_sort text, p_page int) RETURNS text[] LANGUAGE plpgsql AS $fn$
DECLARE
    v_names text[] := '{}';
    v_at timestamptz;
    v_id uuid;
    v_row record;
    v_n int;
BEGIN
    PERFORM tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
    LOOP
        v_n := 0;
        FOR v_row IN SELECT * FROM public.list_forum_posts('f4320000-0000-0000-0000-000000000001', p_sort,
                                                           p_limit => p_page, p_before_at => v_at, p_before_id => v_id) LOOP
            v_n := v_n + 1;
            IF v_row.name LIKE 'Page %' OR v_row.pinned THEN
                v_names := v_names || v_row.name;
            END IF;
            v_at := v_row.sort_at;
            v_id := v_row.id;
        END LOOP;
        EXIT WHEN v_n < p_page;
    END LOOP;
    PERFORM tests.clear_authentication();
    RETURN v_names;
END;
$fn$;

SELECT is(pg_temp.walk('activity', 5),
    ARRAY['Read me first', 'Page 12', 'Page 11', 'Page 10', 'Page 09', 'Page 08', 'Page 07', 'Page 06', 'Page 05',
          'Page 04', 'Page 03', 'Page 02', 'Page 01'],
    'pages by activity list every post once, latest message first, the pinned post on the first page only');
SELECT is(pg_temp.walk('creation', 5),
    ARRAY['Read me first', 'Page 01', 'Page 02', 'Page 03', 'Page 04', 'Page 05', 'Page 06', 'Page 07', 'Page 08',
          'Page 09', 'Page 10', 'Page 11', 'Page 12'],
    'pages by creation list every post once, newest post first');
SELECT is(pg_temp.names('bbbbbbbb-0000-0000-0000-000000000002', false, 'activity',
                        ARRAY['f432a000-0000-0000-0000-000000000001']::uuid[]),
    ARRAY['Read me first', 'Page 12', 'Page 08', 'Page 04'],
    'a tag filter keeps the order and the pinned post that carries the tag');
SELECT is(pg_temp.names('bbbbbbbb-0000-0000-0000-000000000002', false, 'activity', NULL, 'body of old'),
    ARRAY['Old question'], 'search matches a starter''s text');
SELECT is(pg_temp.names('bbbbbbbb-0000-0000-0000-000000000002', false, 'creation', NULL, 'PAGE 0'),
    ARRAY['Page 01', 'Page 02', 'Page 03', 'Page 04', 'Page 05', 'Page 06', 'Page 07', 'Page 08', 'Page 09'],
    'search matches titles, in the chosen order');
SELECT is(pg_temp.names('bbbbbbbb-0000-0000-0000-000000000002', false, 'activity', NULL, 'read me'),
    ARRAY['Read me first'], 'search finds the pinned post');
SELECT is(pg_temp.names('bbbbbbbb-0000-0000-0000-000000000002', true, 'creation'),
    ARRAY['Bridged post', 'Imported and locked'],
    'closed posts list by creation too');
SELECT is(pg_temp.names('cccccccc-0000-0000-0000-000000000003'), '{}'::text[],
    'an account that cannot view the forum lists nothing');

SELECT is(
    (SELECT array_agg(indexname::text ORDER BY indexname) FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'threads' AND indexname LIKE 'idx_threads_forum_%'),
    ARRAY['idx_threads_forum_closed_activity', 'idx_threads_forum_closed_created',
          'idx_threads_forum_open_activity', 'idx_threads_forum_open_created', 'idx_threads_forum_pinned'],
    'each set and sort of the list has its index');

-- The page's bound and order come from the index. Fifteen rows sort for less than an index walk
-- costs, so the planner's other choices are off.
CREATE FUNCTION tests.plan_of(p_sql text) RETURNS text LANGUAGE plpgsql AS $fn$
DECLARE
    v_line text;
    v_plan text := '';
BEGIN
    FOR v_line IN EXECUTE 'EXPLAIN (COSTS OFF) ' || p_sql LOOP
        v_plan := v_plan || v_line || E'\n';
    END LOOP;
    RETURN v_plan;
END;
$fn$;
GRANT EXECUTE ON FUNCTION tests.plan_of(text) TO authenticated;
SET LOCAL enable_seqscan = off;
SET LOCAL enable_bitmapscan = off;
SET LOCAL enable_sort = off;
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT matches(
    tests.plan_of($q$SELECT t.id FROM public.threads t
        WHERE t.channel_id = 'f4320000-0000-0000-0000-000000000001'
          AND (t.archived IS NOT TRUE OR t.auto_archived) AND NOT t.pinned
          AND (GREATEST(t.last_message_at, t.created_at), t.id)
              < (CASE WHEN now() IS NULL THEN 'infinity'::timestamptz ELSE now() END,
                 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)
        ORDER BY GREATEST(t.last_message_at, t.created_at) DESC, t.id DESC LIMIT 5$q$),
    'Index Scan Backward using idx_threads_forum_open_activity[^\n]*\n\s+Index Cond: \(\(channel_id = [^\n]*ROW\(GREATEST',
    'under RLS the page bound of the activity order is an index condition');
SELECT tests.clear_authentication();

SELECT * FROM finish();
ROLLBACK;
