-- The bot gateway's forum feeds, bridged renames and post starts (20261203200001_forum_bridge_feed.sql).
--
-- Fixture server_1 (alice owns it) and #general. Added: forums help and ideas with tags question
-- and solved (moderated); bridge434, installed with manage_channels, running a Discord bridge on server_1 that pairs help and
-- #general, with a running history import of help; bot434, a bot with no bridge. Discord users:
-- dana (...9001) opted out; eve (...9002), gus (...9004) and hank (...9005) opt out during the
-- file; finn (...9003) at its end.

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(63);

INSERT INTO public.channels (id, server_id, name, type)
VALUES ('f4340000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'help', 15),
       ('f4340000-0000-0000-0000-000000000002', '55555555-0000-0000-0000-000000000005', 'ideas', 15);
INSERT INTO public.forum_tags (id, channel_id, name, moderated, position) VALUES
    ('f434a000-0000-0000-0000-000000000001', 'f4340000-0000-0000-0000-000000000001', 'question', false, 0),
    ('f434a000-0000-0000-0000-000000000002', 'f4340000-0000-0000-0000-000000000001', 'solved', true, 1);

INSERT INTO public.bots (id, username, display_name, owner_id, is_public, bot_type) VALUES
  ('f434b000-0000-0000-0000-000000000001', 'bot434', 'Helper', '11111111-0000-0000-0000-000000000001', false, NULL),
  ('f434b000-0000-0000-0000-000000000002', 'bridge434', 'Bridge', '11111111-0000-0000-0000-000000000001', false, 'bridge');
INSERT INTO public.bot_server_permissions (bot_id, server_id, installed_by, is_active, read_messages, send_messages, manage_channels)
VALUES ('f434b000-0000-0000-0000-000000000002', '55555555-0000-0000-0000-000000000005', '11111111-0000-0000-0000-000000000001', true, true, true, true);
INSERT INTO public.discord_bridges (id, server_id, mode, bot_id, discord_guild_id, created_by)
VALUES ('f434d000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'self',
        'f434b000-0000-0000-0000-000000000002', '900000000000000434', '11111111-0000-0000-0000-000000000001');
INSERT INTO public.discord_bridge_channels (bridge_id, harmony_channel_id, discord_channel_id, direction) VALUES
    ('f434d000-0000-0000-0000-000000000001', 'f4340000-0000-0000-0000-000000000001', '4340000000000000001', 'both'),
    ('f434d000-0000-0000-0000-000000000001', '66666666-0000-0000-0000-000000000006', '4340000000000000002', 'both');
UPDATE public.instance_config SET config_value = '"self_run"' WHERE config_key = 'bridge_history_import';
SELECT count(*) FROM public.discord_bridge_import_start_internal('f434d000-0000-0000-0000-000000000001', NULL, 'discord', NULL);
CREATE TEMP TABLE job434 AS
SELECT i.id FROM public.discord_bridge_imports i
 WHERE i.bridge_id = 'f434d000-0000-0000-0000-000000000001'
   AND i.harmony_channel_id = 'f4340000-0000-0000-0000-000000000001';
SELECT public.discord_bridge_import_update('f434d000-0000-0000-0000-000000000001', (SELECT id FROM job434), '{"state": "running"}');

SELECT public.bridge_privacy_set_optout('55555555-0000-0000-0000-000000000005', 'discord', '4340000000000009001', true);

CREATE TEMP TABLE t434 (k text PRIMARY KEY, v uuid);
GRANT ALL ON t434 TO service_role;
CREATE FUNCTION pg_temp.v(p_key text) RETURNS uuid LANGUAGE sql STABLE AS $fn$
  SELECT v FROM t434 WHERE k = p_key
$fn$;
GRANT EXECUTE ON FUNCTION pg_temp.v(text) TO service_role;
-- A post of help the bridge opens for a Discord thread p_owner started.
CREATE FUNCTION pg_temp.post(p_name text, p_did text, p_owner text) RETURNS uuid LANGUAGE sql AS $fn$
  SELECT public.bot_create_thread('f434b000-0000-0000-0000-000000000002', 'f4340000-0000-0000-0000-000000000001', p_name,
      p_discord_thread_id => p_did,
      p_discord_user => CASE WHEN p_owner IS NOT NULL THEN jsonb_build_object('id', p_owner, 'username', 'u' || right(p_owner, 1)) END)
$fn$;
-- The thread's name after the bridge renames it; p_owner is the patch's discord_user.
CREATE FUNCTION pg_temp.renamed(p_thread uuid, p_name text, p_owner text DEFAULT NULL) RETURNS text LANGUAGE plpgsql AS $fn$
BEGIN
    PERFORM public.bot_update_thread('f434b000-0000-0000-0000-000000000002', p_thread, jsonb_strip_nulls(jsonb_build_object(
        'name', p_name, 'discord_user', CASE WHEN p_owner IS NOT NULL THEN jsonb_build_object('id', p_owner) END)));
    RETURN (SELECT t.name FROM public.threads t WHERE t.id = p_thread);
END;
$fn$;
CREATE FUNCTION pg_temp.notice(p_thread uuid) RETURNS jsonb LANGUAGE sql STABLE AS $fn$
  SELECT m.metadata FROM public.messages m
   WHERE m.metadata ->> 'type' = 'thread_created' AND m.metadata ->> 'thread_id' = p_thread::text
$fn$;
CREATE FUNCTION pg_temp.start(p_thread uuid) RETURNS public.bot_post_starts LANGUAGE sql STABLE AS $fn$
  SELECT s FROM public.bot_post_starts s WHERE s.thread_id = p_thread
$fn$;
CREATE FUNCTION pg_temp.feed_ids(p_at timestamptz, p_id uuid, p_limit integer) RETURNS uuid[] LANGUAGE sql AS $fn$
  SELECT ARRAY(SELECT (e.row ->> 'id')::uuid
                 FROM jsonb_array_elements(public.thread_state_changes(p_at, p_id, p_limit) -> 'rows') WITH ORDINALITY AS e(row, n)
                ORDER BY e.n)
$fn$;

INSERT INTO t434 VALUES
  ('finn', pg_temp.post('Finn asks', '4340000000000000011', '4340000000000009003')),
  ('dana', pg_temp.post('Dana asks', '4340000000000000012', '4340000000000009001')),
  ('eve', pg_temp.post('Eve asks', '4340000000000000013', '4340000000000009002')),
  ('plain', pg_temp.post('No starter named', '4340000000000000016', NULL));

-- ---------------------------------------------------------------------------
-- thread_state_changes, forum_setting_changes
-- ---------------------------------------------------------------------------

SELECT is(public.thread_state_changes(NULL, NULL, 10) -> 'rows', '[]'::jsonb, 'a NULL position reads no thread');

-- Three posts under one stamp and one after it; the trigger replaces a supplied stamp.
ALTER TABLE public.threads DISABLE TRIGGER zz_threads_state_changed;
UPDATE public.threads SET state_changed_at = '2100-01-01 00:00:00.000001+00'
 WHERE id IN (pg_temp.v('finn'), pg_temp.v('dana'), pg_temp.v('eve'));
UPDATE public.threads SET state_changed_at = '2100-01-01 00:00:00.000002+00' WHERE id = pg_temp.v('plain');
ALTER TABLE public.threads ENABLE TRIGGER zz_threads_state_changed;

CREATE TEMP TABLE page434 AS
SELECT public.thread_state_changes('2100-01-01 00:00:00+00', '00000000-0000-0000-0000-000000000000', 2) AS first;
SELECT is(
    pg_temp.feed_ids('2100-01-01 00:00:00+00', '00000000-0000-0000-0000-000000000000', 2)
    || pg_temp.feed_ids((SELECT (first #>> '{rows,1,state_changed_at}')::timestamptz FROM page434),
                        (SELECT (first #>> '{rows,1,id}')::uuid FROM page434), 2),
    ARRAY(SELECT t.id FROM public.threads t WHERE t.state_changed_at >= '2100-01-01' ORDER BY t.state_changed_at, t.id),
    'two pages read every stamped thread once in (stamp, id) order, across a page boundary inside one stamp');
SELECT is(pg_temp.feed_ids('2100-01-01 00:00:00.000001+00', 'ffffffff-ffff-ffff-ffff-ffffffffffff', 10),
    ARRAY[pg_temp.v('plain')], 'a position at the end of one stamp reads the next');
SELECT is(((SELECT first FROM page434) ->> 'now')::timestamptz, now(), 'the answer carries the database clock');
SELECT ok((SELECT first #> '{rows,0}' FROM page434) ?& ARRAY['id', 'channel_id', 'parent_message_id', 'name', 'archived',
           'locked', 'created_at', 'applied_tags', 'pinned', 'state_changed_at', 'archived_at', 'last_message_at',
           'auto_archive_duration'],
    'a row is the thread as THREAD_UPDATE sends it');
SELECT is(cardinality(pg_temp.feed_ids('2100-01-01 00:00:00+00', '00000000-0000-0000-0000-000000000000', 0)), 1,
    'a limit below 1 reads one row');
UPDATE public.threads SET state_changed_at = NULL WHERE state_changed_at >= '2100-01-01';

ALTER TABLE public.forum_settings DISABLE TRIGGER a_forum_settings_stamp;
UPDATE public.forum_settings SET updated_at = '2100-01-01 00:00:00.000001+00'
 WHERE channel_id IN ('f4340000-0000-0000-0000-000000000001', 'f4340000-0000-0000-0000-000000000002');
ALTER TABLE public.forum_settings ENABLE TRIGGER a_forum_settings_stamp;
SELECT is(public.forum_setting_changes('2100-01-01 00:00:00+00', '00000000-0000-0000-0000-000000000000', 1) -> 'rows',
    jsonb_build_array(jsonb_build_object('channel_id', 'f4340000-0000-0000-0000-000000000001',
                                         'updated_at', '2100-01-01 00:00:00.000001+00'::timestamptz)),
    'the forum feed reads one forum a page');
SELECT is(public.forum_setting_changes('2100-01-01 00:00:00.000001+00', 'f4340000-0000-0000-0000-000000000001', 10) #>> '{rows,0,channel_id}',
    'f4340000-0000-0000-0000-000000000002', 'and the next from its (updated_at, channel_id) position');
SELECT is(public.forum_setting_changes('2100-01-01 00:00:00.000001+00', 'f4340000-0000-0000-0000-000000000002', 10) -> 'rows',
    '[]'::jsonb, 'and nothing after the last');

-- ---------------------------------------------------------------------------
-- bot_update_thread: a name is its Discord author's text
-- ---------------------------------------------------------------------------

SELECT is((SELECT name FROM public.threads WHERE id = pg_temp.v('dana')), 'Thread',
    'the post of an opted-out starter opens as Thread');
SELECT is(pg_temp.renamed(pg_temp.v('finn'), 'Finn renamed'), 'Finn renamed', 'the bridge renames a post whose starter did not opt out');
SELECT is(pg_temp.renamed(pg_temp.v('dana'), 'Dana renamed'), 'Thread',
    'a rename of a post opened as Thread keeps Thread: nothing names its starter');
SELECT is(pg_temp.renamed(pg_temp.v('dana'), 'Dana renamed', '4340000000000009001'), 'Thread',
    'and keeps it when the patch names the opted-out starter');
SELECT is(pg_temp.renamed(pg_temp.v('plain'), 'Renamed plainly'), 'Renamed plainly',
    'a post whose notice names nobody takes a rename while it is not titled Thread');

SELECT public.bridge_privacy_set_optout('55555555-0000-0000-0000-000000000005', 'discord', '4340000000000009002', true);
SELECT is(pg_temp.renamed(pg_temp.v('eve'), 'Eve renamed'), 'Thread',
    'a rename of a post whose named starter opted out since is stored as Thread');
SELECT public.bot_update_thread('f434b000-0000-0000-0000-000000000002', pg_temp.v('eve'), '{"name": "Eve again", "locked": true}');
SELECT results_eq(
    $q$SELECT name, locked FROM public.threads WHERE id = pg_temp.v('eve')$q$,
    $q$VALUES ('Thread'::text, true)$q$, 'the other fields of that patch apply');
SELECT public.bot_update_thread('f434b000-0000-0000-0000-000000000002', pg_temp.v('eve'), '{"locked": false}');

SELECT is(pg_temp.renamed(pg_temp.v('dana'), 'A moderator renamed', '4340000000000009003'), 'A moderator renamed',
    'a patch naming a starter who did not opt out renames a post opened as Thread');
SELECT is(pg_temp.renamed(pg_temp.v('dana'), 'Junk id', 'not-a-snowflake'), 'Junk id',
    'a discord_user without a Discord id names nobody');
SELECT throws_ok(
    $q$SELECT public.bot_update_thread('f434b000-0000-0000-0000-000000000002', pg_temp.v('finn'), '{"name": "x", "discord_user": "4340000000000009003"}')$q$,
    '22023', 'discord_user must be an object', 'discord_user is an object');

-- A thread finn started on gus's bridged message: Discord titles it from the message.
INSERT INTO public.messages (id, channel_id, bot_id, content, metadata)
VALUES ('f4340000-0000-0000-0000-0000000000a1', '66666666-0000-0000-0000-000000000006', 'f434b000-0000-0000-0000-000000000002',
        '[{"type": "text", "text": "gus wrote this"}]',
        jsonb_build_object('discord_user', jsonb_build_object('id', '4340000000000009004', 'username', 'gus'),
                           'discord_message_id', '4340000000000000014', 'bot', true));
INSERT INTO t434 VALUES ('on-gus', public.bot_create_thread(
    'f434b000-0000-0000-0000-000000000002', '66666666-0000-0000-0000-000000000006', 'gus wrote this',
    p_parent_message_id => 'f4340000-0000-0000-0000-0000000000a1', p_discord_thread_id => '4340000000000000014',
    p_discord_user => '{"id": "4340000000000009003", "username": "finn"}'));
SELECT public.bridge_privacy_set_optout('55555555-0000-0000-0000-000000000005', 'discord', '4340000000000009004', true);
SELECT is(pg_temp.renamed(pg_temp.v('on-gus'), 'gus wrote that'), 'Thread',
    'a rename of a thread on the message of an author who opted out is stored as Thread');

-- An import stores an opted-out starter's post as Thread.
INSERT INTO t434 VALUES ('imported', public.bridge_import_thread('f434b000-0000-0000-0000-000000000002', (SELECT id FROM job434),
    '{"discord_thread_id": "4340000000000000015", "name": "Dana imported", "created_at": "2020-06-01T00:00:00Z",
      "discord_user": {"id": "4340000000000009001"}}'));
SELECT is((SELECT name FROM public.threads WHERE id = pg_temp.v('imported')), 'Thread', 'an import stores it as Thread');
SELECT is(pg_temp.renamed(pg_temp.v('imported'), 'Dana imported, renamed'), 'Thread', 'and a rename over the bridge keeps Thread');

-- ---------------------------------------------------------------------------
-- bot_post_starts
-- ---------------------------------------------------------------------------

SELECT is((pg_temp.start(pg_temp.v('finn'))).args - 'created_at',
    '{"name": "Finn asks", "discord_thread_id": "4340000000000000011", "applied_tags": [],
      "discord_user": {"id": "4340000000000009003", "username": "u3"}}'::jsonb,
    'a forum post a bot opens awaits its first message, with what reopens it');
SELECT ok((pg_temp.start(pg_temp.v('finn'))).discarded_at IS NULL AND (pg_temp.start(pg_temp.v('finn'))).bot_id = 'f434b000-0000-0000-0000-000000000002',
    'under the bot that opened it');
SELECT is((pg_temp.start(pg_temp.v('dana'))).args,
    '{"name": "Thread", "discord_thread_id": "4340000000000000012", "applied_tags": []}'::jsonb,
    'a withheld title is kept as Thread, without its starter');
SELECT is((SELECT count(*)::int FROM public.bot_post_starts WHERE thread_id IN (pg_temp.v('on-gus'), pg_temp.v('imported'))), 0,
    'a thread outside a forum and an imported post await nothing');

SELECT is(public.bot_discard_post_start('f434b000-0000-0000-0000-000000000001', pg_temp.v('finn')), false,
    'another bot discards nothing');
SELECT is((SELECT count(*)::int FROM public.threads WHERE id = pg_temp.v('finn')), 1, 'and the post stays');

-- eve's post takes a message, as the gateway stores a bot's.
INSERT INTO public.messages (channel_id, thread_id, bot_id, content, metadata)
VALUES ('f4340000-0000-0000-0000-000000000001', pg_temp.v('eve'), 'f434b000-0000-0000-0000-000000000002',
        '[{"type": "text", "text": "a reply from someone else"}]', '{"bot": true}');
SELECT is(public.bot_discard_post_start('f434b000-0000-0000-0000-000000000002', pg_temp.v('eve')), false,
    'a post that holds a message is not discarded');
SELECT is((SELECT count(*)::int FROM public.threads WHERE id = pg_temp.v('eve'))
          + (SELECT count(*)::int FROM public.bot_post_starts WHERE thread_id = pg_temp.v('eve')), 1,
    'it stays, and awaits nothing more');

UPDATE public.threads SET applied_tags = ARRAY['f434a000-0000-0000-0000-000000000002']::uuid[], auto_archive_duration = 4320
 WHERE id = pg_temp.v('finn');
SELECT is(public.bot_discard_post_start('f434b000-0000-0000-0000-000000000002', pg_temp.v('finn')), true,
    'the bot discards its post that holds no message');
SELECT is((SELECT count(*)::int FROM public.threads WHERE id = pg_temp.v('finn'))
          + (SELECT count(*)::int FROM public.messages WHERE metadata ->> 'thread_id' = pg_temp.v('finn')::text)
          + (SELECT count(*)::int FROM public.discord_bridge_threads WHERE discord_thread_id = '4340000000000000011'), 0,
    'the post, its notice and its Discord pair are gone');
SELECT is((SELECT count(*)::int FROM public.discord_bridge_deleted_threads WHERE discord_thread_id = '4340000000000000011'), 0,
    'and it is not recorded as deleted by a person');
SELECT ok((pg_temp.start(pg_temp.v('finn'))).discarded_at IS NOT NULL
          AND (pg_temp.start(pg_temp.v('finn'))).args @> '{"name": "Finn renamed", "auto_archive_duration": 4320,
                 "applied_tags": ["f434a000-0000-0000-0000-000000000002"]}'::jsonb,
    'its row is kept as discarded, with the title, tags and archive duration the post had');
SELECT is(public.bot_discard_post_start('f434b000-0000-0000-0000-000000000002', pg_temp.v('finn')), false,
    'a discarded post is not discarded twice');

SELECT is(public.bot_reopen_post_start('f434b000-0000-0000-0000-000000000001', 'f4340000-0000-0000-0000-000000000001', pg_temp.v('finn')),
    NULL, 'another bot reopens nothing');
SELECT is(public.bot_reopen_post_start('f434b000-0000-0000-0000-000000000002', 'f4340000-0000-0000-0000-000000000002', pg_temp.v('finn')),
    NULL, 'nor does the bot in another channel');
SELECT is(public.bot_reopen_post_start('f434b000-0000-0000-0000-000000000002', 'f4340000-0000-0000-0000-000000000001', pg_temp.v('eve')),
    NULL, 'a post that was not discarded is not reopened');
SELECT is(public.bot_reopen_post_start('f434b000-0000-0000-0000-000000000002', 'f4340000-0000-0000-0000-000000000001', pg_temp.v('finn')),
    pg_temp.v('finn'), 'the bot reopens its discarded post under the same id');
SELECT results_eq(
    $q$SELECT t.name, t.applied_tags, t.auto_archive_duration, t.created_by IS NULL,
              (SELECT bt.discord_thread_id FROM public.discord_bridge_threads bt WHERE bt.thread_id = t.id)
         FROM public.threads t WHERE t.id = pg_temp.v('finn')$q$,
    $q$VALUES ('Finn renamed'::text, ARRAY['f434a000-0000-0000-0000-000000000002']::uuid[], 4320, true, '4340000000000000011'::text)$q$,
    'with its title, tags, archive duration and Discord pair');
SELECT is(pg_temp.notice(pg_temp.v('finn')) #>> '{discord_user,id}', '4340000000000009003', 'and a notice naming its starter');
SELECT ok((pg_temp.start(pg_temp.v('finn'))).discarded_at IS NULL, 'it awaits its first message again');

-- The Discord thread of a discarded post is paired with a new post: the old id answers the new post.
INSERT INTO t434 VALUES ('stale', pg_temp.post('Opened twice', '4340000000000000017', '4340000000000009003'));
SELECT public.bot_discard_post_start('f434b000-0000-0000-0000-000000000002', pg_temp.v('stale'));
INSERT INTO t434 VALUES ('fresh', pg_temp.post('Opened twice', '4340000000000000017', '4340000000000009003'));
SELECT is(public.bot_reopen_post_start('f434b000-0000-0000-0000-000000000002', 'f4340000-0000-0000-0000-000000000001', pg_temp.v('stale')),
    pg_temp.v('fresh'), 'a discarded post whose Discord thread has a post now answers that post');
SELECT is((SELECT count(*)::int FROM public.threads WHERE id = pg_temp.v('stale')), 0, 'and is not opened a second time');

-- bot_sweep_post_starts. waiting holds no message; answered holds one; removed was deleted by a
-- person; young opened inside the grace; hank's is discarded and names him.
INSERT INTO t434 VALUES
  ('waiting', pg_temp.post('Waiting', '4340000000000000021', '4340000000000009003')),
  ('answered', pg_temp.post('Answered', '4340000000000000022', '4340000000000009003')),
  ('removed', pg_temp.post('Removed', '4340000000000000023', '4340000000000009003')),
  ('young', pg_temp.post('Young', '4340000000000000024', '4340000000000009003')),
  ('hank', pg_temp.post('Hank asks', '4340000000000000025', '4340000000000009005'));
INSERT INTO public.messages (channel_id, thread_id, bot_id, content, metadata)
VALUES ('f4340000-0000-0000-0000-000000000001', pg_temp.v('answered'), 'f434b000-0000-0000-0000-000000000002',
        '[{"type": "text", "text": "first message"}]', '{"bot": true}');
DELETE FROM public.threads WHERE id = pg_temp.v('removed');
SELECT public.bot_discard_post_start('f434b000-0000-0000-0000-000000000002', pg_temp.v('hank'));
UPDATE public.bot_post_starts SET opened_at = now() - interval '601 seconds'
 WHERE thread_id IN (pg_temp.v('waiting'), pg_temp.v('answered'), pg_temp.v('removed'), pg_temp.v('fresh'), pg_temp.v('finn'),
                     pg_temp.v('dana'), pg_temp.v('plain'));
UPDATE public.bot_post_starts SET opened_at = now() - interval '599 seconds' WHERE thread_id = pg_temp.v('young');
UPDATE public.bot_post_starts SET discarded_at = now() - interval '31 days' WHERE thread_id = pg_temp.v('stale');
SELECT public.bridge_privacy_set_optout('55555555-0000-0000-0000-000000000005', 'discord', '4340000000000009005', true);
-- finn, dana and plain are the posts above that still hold no message.
INSERT INTO public.messages (channel_id, thread_id, bot_id, content, metadata)
SELECT 'f4340000-0000-0000-0000-000000000001', pg_temp.v(k), 'f434b000-0000-0000-0000-000000000002',
       '[{"type": "text", "text": "first message"}]', '{"bot": true}'
  FROM unnest(ARRAY['finn', 'dana', 'plain', 'fresh']) k;

SELECT is(public.bot_sweep_post_starts(600), 1, 'the sweep discards the one post opened 600 seconds ago that holds no message');
SELECT is((SELECT count(*)::int FROM public.threads WHERE id = pg_temp.v('waiting')), 0, 'that post is gone');
SELECT ok((pg_temp.start(pg_temp.v('waiting'))).discarded_at IS NOT NULL, 'and its row is kept as discarded');
SELECT is((SELECT count(*)::int FROM public.threads WHERE id = pg_temp.v('answered'))
          + (SELECT count(*)::int FROM public.bot_post_starts WHERE thread_id = pg_temp.v('answered')), 1,
    'a post that holds a message stays, and its row goes');
SELECT is((SELECT count(*)::int FROM public.bot_post_starts WHERE thread_id = pg_temp.v('removed')), 0,
    'the row of a post a person deleted goes');
SELECT is(public.bot_reopen_post_start('f434b000-0000-0000-0000-000000000002', 'f4340000-0000-0000-0000-000000000001', pg_temp.v('removed')),
    NULL, 'and that post is not reopened');
SELECT ok((SELECT count(*) = 1 FROM public.threads WHERE id = pg_temp.v('young'))
          AND (pg_temp.start(pg_temp.v('young'))).discarded_at IS NULL, 'a post inside the grace waits on');
SELECT is((SELECT count(*)::int FROM public.bot_post_starts WHERE thread_id = pg_temp.v('stale')), 0,
    'a row discarded 30 days ago goes');
SELECT is((pg_temp.start(pg_temp.v('hank'))).args - 'created_at',
    '{"name": "Thread", "discord_thread_id": "4340000000000000025", "applied_tags": [], "auto_archive_duration": 1440}'::jsonb,
    'a discarded row whose starter opted out loses the title and the starter');
SELECT is(public.bot_sweep_post_starts(600), 0, 'a second sweep finds nothing');

-- finn opts out while his post is discarded: it reopens as Thread, naming nobody.
SELECT public.bot_discard_post_start('f434b000-0000-0000-0000-000000000002', pg_temp.v('young'));
SELECT public.bridge_privacy_set_optout('55555555-0000-0000-0000-000000000005', 'discord', '4340000000000009003', true);
SELECT is(public.bot_reopen_post_start('f434b000-0000-0000-0000-000000000002', 'f4340000-0000-0000-0000-000000000001', pg_temp.v('young')),
    pg_temp.v('young'), 'a post whose starter opted out while it was discarded reopens');
SELECT ok((SELECT name = 'Thread' FROM public.threads WHERE id = pg_temp.v('young'))
          AND NOT pg_temp.notice(pg_temp.v('young')) ? 'discord_user'
          AND (pg_temp.start(pg_temp.v('young'))).args ->> 'name' = 'Thread'
          AND NOT (pg_temp.start(pg_temp.v('young'))).args ? 'discord_user',
    'as Thread, with a notice and a row that name nobody');

-- A bot with no bridge: its post reopens with its unmoderated tag.
INSERT INTO t434 VALUES ('own', public.bot_create_thread('f434b000-0000-0000-0000-000000000001', 'f4340000-0000-0000-0000-000000000001',
    'Release notes', p_applied_tags => ARRAY['f434a000-0000-0000-0000-000000000001']::uuid[]));
SELECT public.bot_discard_post_start('f434b000-0000-0000-0000-000000000001', pg_temp.v('own'));
SELECT is(public.bot_reopen_post_start('f434b000-0000-0000-0000-000000000001', 'f4340000-0000-0000-0000-000000000001', pg_temp.v('own')),
    pg_temp.v('own'), 'a bot without a bridge reopens its post');
SELECT results_eq(
    $q$SELECT name, applied_tags FROM public.threads WHERE id = pg_temp.v('own')$q$,
    $q$VALUES ('Release notes'::text, ARRAY['f434a000-0000-0000-0000-000000000001']::uuid[])$q$, 'with its title and tag');

-- ---------------------------------------------------------------------------
-- A locked thread, and grants
-- ---------------------------------------------------------------------------

UPDATE public.threads SET locked = true WHERE id = pg_temp.v('eve');
SET LOCAL ROLE service_role;
INSERT INTO public.messages (channel_id, thread_id, bot_id, content, metadata)
VALUES ('f4340000-0000-0000-0000-000000000001', pg_temp.v('eve'), 'f434b000-0000-0000-0000-000000000002',
        '[{"type": "text", "text": "a moderator on Discord"}]', '{"bot": true}');
RESET ROLE;
SELECT is((SELECT count(*)::int FROM public.messages
            WHERE thread_id = pg_temp.v('eve') AND content @> '[{"text": "a moderator on Discord"}]'), 1,
    'the service role stores a bot''s message in a locked thread: the gateway decides which bot may');
SELECT is(public.channel_send_permission(pg_temp.v('eve'), '11111111-0000-0000-0000-000000000001'), 'MANAGE_THREADS',
    'which is MANAGE_THREADS, as for a member');

SELECT ok(has_function_privilege('service_role', 'public.thread_state_changes(timestamptz, uuid, integer)', 'EXECUTE')
      AND has_function_privilege('service_role', 'public.forum_setting_changes(timestamptz, uuid, integer)', 'EXECUTE')
      AND has_function_privilege('service_role', 'public.bot_discard_post_start(uuid, uuid)', 'EXECUTE')
      AND has_function_privilege('service_role', 'public.bot_reopen_post_start(uuid, uuid, uuid)', 'EXECUTE')
      AND has_function_privilege('service_role', 'public.bot_sweep_post_starts(integer)', 'EXECUTE'),
    'the service role reads the feeds and runs the post start functions');
SELECT ok(NOT has_function_privilege('authenticated', 'public.thread_state_changes(timestamptz, uuid, integer)', 'EXECUTE')
      AND NOT has_function_privilege('anon', 'public.forum_setting_changes(timestamptz, uuid, integer)', 'EXECUTE')
      AND NOT has_function_privilege('authenticated', 'public.bot_discard_post_start(uuid, uuid)', 'EXECUTE')
      AND NOT has_function_privilege('authenticated', 'public.bot_reopen_post_start(uuid, uuid, uuid)', 'EXECUTE')
      AND NOT has_function_privilege('authenticated', 'public.bot_sweep_post_starts(integer)', 'EXECUTE')
      AND NOT has_function_privilege('service_role', 'public.post_start_discard(uuid)', 'EXECUTE'),
    'clients run none of them, and no API role runs post_start_discard');
SELECT ok(NOT has_table_privilege('authenticated', 'public.bot_post_starts', 'SELECT')
      AND NOT has_table_privilege('anon', 'public.bot_post_starts', 'SELECT')
      AND (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.bot_post_starts'::regclass),
    'clients do not read bot_post_starts');

SELECT * FROM finish();
ROLLBACK;
