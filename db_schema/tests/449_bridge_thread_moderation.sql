-- A Discord bridge's thread writes against Harmony's moderation (20261203200001_forum_bridge_feed.sql):
-- bot_update_thread and the forum tag and settings writes need the bits a member needs
-- (bot_channel_bits), an import pins only with MANAGE_THREADS, a post that is locked, closed or
-- pinned is never discarded, and a bridged thread whose title AutoMod blocks opens as 'Thread'.
--
-- Fixture server_1 (alice owns it) and #general. Added: forum help449 with tags question and solved
-- (moderated); bridge449 running a Discord bridge on server_1 that pairs help449 and #general,
-- installed with read and send only; a running history import of help449. MANAGE_CHANNELS 4,
-- MANAGE_THREADS 4294967296.

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(43);

INSERT INTO public.channels (id, server_id, name, type)
VALUES ('f4490000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'help449', 15);
INSERT INTO public.forum_tags (id, channel_id, name, moderated, position) VALUES
    ('f449a000-0000-0000-0000-000000000001', 'f4490000-0000-0000-0000-000000000001', 'question', false, 0),
    ('f449a000-0000-0000-0000-000000000002', 'f4490000-0000-0000-0000-000000000001', 'solved', true, 1);
INSERT INTO public.bots (id, username, display_name, owner_id, is_public, bot_type) VALUES
  ('f449b000-0000-0000-0000-000000000002', 'bridge449', 'Bridge', '11111111-0000-0000-0000-000000000001', false, 'bridge');
INSERT INTO public.bot_server_permissions (bot_id, server_id, installed_by, is_active, read_messages, send_messages) VALUES
  ('f449b000-0000-0000-0000-000000000002', '55555555-0000-0000-0000-000000000005', '11111111-0000-0000-0000-000000000001',
   true, true, true);
INSERT INTO public.discord_bridges (id, server_id, mode, bot_id, discord_guild_id, created_by)
VALUES ('f449d000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'self',
        'f449b000-0000-0000-0000-000000000002', '900000000000000449', '11111111-0000-0000-0000-000000000001');
INSERT INTO public.discord_bridge_channels (bridge_id, harmony_channel_id, discord_channel_id, direction) VALUES
    ('f449d000-0000-0000-0000-000000000001', 'f4490000-0000-0000-0000-000000000001', '4490000000000000001', 'both'),
    ('f449d000-0000-0000-0000-000000000001', '66666666-0000-0000-0000-000000000006', '4490000000000000002', 'both');
UPDATE public.instance_config SET config_value = '"self_run"' WHERE config_key = 'bridge_history_import';
SELECT count(*) FROM public.discord_bridge_import_start_internal('f449d000-0000-0000-0000-000000000001', NULL, 'discord', NULL);
CREATE TEMP TABLE job449 AS
SELECT i.id FROM public.discord_bridge_imports i
 WHERE i.bridge_id = 'f449d000-0000-0000-0000-000000000001'
   AND i.harmony_channel_id = 'f4490000-0000-0000-0000-000000000001';
SELECT public.discord_bridge_import_update('f449d000-0000-0000-0000-000000000001', (SELECT id FROM job449), '{"state": "running"}');

CREATE TEMP TABLE t449 (k text PRIMARY KEY, v uuid);
CREATE FUNCTION pg_temp.v(p_key text) RETURNS uuid LANGUAGE sql STABLE AS $fn$
  SELECT v FROM t449 WHERE k = p_key
$fn$;
CREATE FUNCTION pg_temp.post(p_key text, p_name text, p_did text) RETURNS uuid LANGUAGE sql AS $fn$
  INSERT INTO t449 VALUES (p_key, public.bot_create_thread('f449b000-0000-0000-0000-000000000002',
      'f4490000-0000-0000-0000-000000000001', p_name, p_discord_thread_id => p_did,
      p_discord_user => '{"id": "4490000000000009001", "username": "dana"}'::jsonb))
  RETURNING v
$fn$;
CREATE FUNCTION pg_temp.patch(p_thread uuid, p_patch jsonb) RETURNS uuid LANGUAGE sql AS $fn$
  SELECT public.bot_update_thread('f449b000-0000-0000-0000-000000000002', p_thread, p_patch)
$fn$;
CREATE FUNCTION pg_temp.bits() RETURNS bigint LANGUAGE sql STABLE AS $fn$
  SELECT public.bot_channel_bits('f449b000-0000-0000-0000-000000000002', 'f4490000-0000-0000-0000-000000000001')
$fn$;
CREATE FUNCTION pg_temp.everyone_override(p_allow bigint, p_deny bigint) RETURNS void LANGUAGE sql AS $fn$
  DELETE FROM public.channel_permission_overrides o
   USING public.server_roles r
   WHERE o.channel_id = 'f4490000-0000-0000-0000-000000000001' AND o.role_id = r.id AND r.is_default
     AND r.server_id = '55555555-0000-0000-0000-000000000005';
  INSERT INTO public.channel_permission_overrides (channel_id, target_type, role_id, allow_permissions, deny_permissions)
  SELECT 'f4490000-0000-0000-0000-000000000001', 'role', r.id, p_allow, p_deny
    FROM public.server_roles r
   WHERE r.server_id = '55555555-0000-0000-0000-000000000005' AND r.is_default AND (p_allow <> 0 OR p_deny <> 0);
$fn$;
CREATE FUNCTION pg_temp.manage_channels(p_on boolean) RETURNS void LANGUAGE sql AS $fn$
  UPDATE public.bot_server_permissions SET manage_channels = p_on
   WHERE bot_id = 'f449b000-0000-0000-0000-000000000002';
$fn$;

SELECT pg_temp.post('one', 'Post one', '4490000000000000011');
SELECT pg_temp.post('two', 'Post two', '4490000000000000012');

-- ---------------------------------------------------------------------------
-- bot_channel_bits
-- ---------------------------------------------------------------------------

SELECT is(pg_temp.bits() & 4294967296, 0::bigint, 'a read and send install holds no MANAGE_THREADS');
SELECT is(pg_temp.bits() & 24576, 24576::bigint, 'send_messages carries SEND_MESSAGES_IN_THREADS and CREATE_PUBLIC_THREADS');
SELECT is(public.bot_channel_bits('f449b000-0000-0000-0000-000000000002', 'f4490000-0000-0000-0000-00000000dead'), 0::bigint,
    'no bits in a channel of no server');
SELECT pg_temp.everyone_override(0, 2);
SELECT is(pg_temp.bits(), 0::bigint, 'no bits in a channel @everyone cannot view');
UPDATE public.bot_server_permissions SET allowed_channel_ids = ARRAY['f4490000-0000-0000-0000-000000000001']::uuid[]
 WHERE bot_id = 'f449b000-0000-0000-0000-000000000002';
SELECT is(pg_temp.bits() & 4096, 4096::bigint, 'a listed channel grants the install''s bits whatever @everyone''s override denies');
UPDATE public.bot_server_permissions SET allowed_channel_ids = ARRAY['66666666-0000-0000-0000-000000000006']::uuid[]
 WHERE bot_id = 'f449b000-0000-0000-0000-000000000002';
SELECT is(pg_temp.bits(), 0::bigint, 'no bits in a channel the install''s list leaves out');
UPDATE public.bot_server_permissions SET allowed_channel_ids = NULL WHERE bot_id = 'f449b000-0000-0000-0000-000000000002';
SELECT pg_temp.everyone_override(0, 0);

-- ---------------------------------------------------------------------------
-- bot_update_thread
-- ---------------------------------------------------------------------------

SELECT throws_like($q$SELECT pg_temp.patch(pg_temp.v('one'), '{"locked": true}')$q$,
    'MANAGE_THREADS_REQUIRED', 'a bridge without MANAGE_THREADS cannot lock');
SELECT throws_like($q$SELECT pg_temp.patch(pg_temp.v('one'), '{"archived": true}')$q$,
    'MANAGE_THREADS_REQUIRED', 'nor close');
SELECT throws_like($q$SELECT pg_temp.patch(pg_temp.v('one'), '{"pinned": true}')$q$,
    'MANAGE_THREADS_REQUIRED', 'nor pin');
SELECT throws_like($q$SELECT pg_temp.patch(pg_temp.v('one'), '{"applied_tags": ["f449a000-0000-0000-0000-000000000001"]}')$q$,
    'MANAGE_THREADS_REQUIRED', 'nor retag');
SELECT is(pg_temp.patch(pg_temp.v('one'), '{"name": "Post one, renamed", "locked": false, "archived": false, "pinned": false, "applied_tags": [], "auto_archive_duration": 60}'),
    pg_temp.v('one'), 'it renames, sets the archive duration and sends the state the thread has');
SELECT is((SELECT name || '/' || auto_archive_duration FROM public.threads WHERE id = pg_temp.v('one')),
    'Post one, renamed/60', 'and the rename and duration land');

SELECT pg_temp.manage_channels(true);
SELECT is(pg_temp.patch(pg_temp.v('one'), '{"locked": true, "pinned": true, "applied_tags": ["f449a000-0000-0000-0000-000000000002"]}'),
    pg_temp.v('one'), 'an install with manage_channels locks, pins and applies a moderated tag');
SELECT is((SELECT locked AND pinned FROM public.threads WHERE id = pg_temp.v('one')), true, 'and the changes land');
SELECT pg_temp.everyone_override(0, 4294967296);
SELECT throws_like($q$SELECT pg_temp.patch(pg_temp.v('one'), '{"locked": false}')$q$,
    'MANAGE_THREADS_REQUIRED', '@everyone''s override denying MANAGE_THREADS holds for the bridge');
SELECT pg_temp.everyone_override(4294967296, 0);
SELECT pg_temp.manage_channels(false);
SELECT is(pg_temp.patch(pg_temp.v('one'), '{"locked": false}'), pg_temp.v('one'),
    'an override allowing it to @everyone lets a bridge without the flag unlock');
SELECT pg_temp.everyone_override(0, 0);

-- ---------------------------------------------------------------------------
-- bot_save_forum_tag, bot_delete_forum_tag, bot_update_forum_settings
-- ---------------------------------------------------------------------------

SELECT throws_like($q$SELECT public.bot_save_forum_tag('f449b000-0000-0000-0000-000000000002', 'f4490000-0000-0000-0000-000000000001',
        NULL, '{"name": "docs"}')$q$, 'MANAGE_CHANNELS_REQUIRED', 'a bridge without manage_channels adds no tag');
SELECT throws_like($q$SELECT public.bot_delete_forum_tag('f449b000-0000-0000-0000-000000000002', 'f4490000-0000-0000-0000-000000000001',
        'f449a000-0000-0000-0000-000000000002')$q$, 'MANAGE_CHANNELS_REQUIRED', 'deletes none');
SELECT throws_like($q$SELECT public.bot_update_forum_settings('f449b000-0000-0000-0000-000000000002', 'f4490000-0000-0000-0000-000000000001',
        '{"require_tag": false}')$q$, 'MANAGE_CHANNELS_REQUIRED', 'and sets no setting');
SELECT pg_temp.everyone_override(4, 0);
SELECT throws_like($q$SELECT public.bot_save_forum_tag('f449b000-0000-0000-0000-000000000002', 'f4490000-0000-0000-0000-000000000001',
        NULL, '{"name": "docs"}')$q$, 'MANAGE_CHANNELS_REQUIRED', 'the bit alone, without the install''s flag, is not enough');
SELECT pg_temp.everyone_override(0, 4);
SELECT pg_temp.manage_channels(true);
SELECT throws_like($q$SELECT public.bot_update_forum_settings('f449b000-0000-0000-0000-000000000002', 'f4490000-0000-0000-0000-000000000001',
        '{"require_tag": false}')$q$, 'MANAGE_CHANNELS_REQUIRED', 'nor the flag where @everyone''s override denies the bit');
SELECT pg_temp.everyone_override(0, 0);
SELECT is((SELECT name FROM public.bot_save_forum_tag('f449b000-0000-0000-0000-000000000002', 'f4490000-0000-0000-0000-000000000001',
        NULL, '{"name": "docs"}')), 'docs', 'an install with manage_channels adds a tag');
SELECT is(public.bot_delete_forum_tag('f449b000-0000-0000-0000-000000000002', 'f4490000-0000-0000-0000-000000000001',
        'f449a000-0000-0000-0000-000000000002'), true, 'and deletes one');
SELECT pg_temp.manage_channels(false);

-- ---------------------------------------------------------------------------
-- bridge_import_thread
-- ---------------------------------------------------------------------------

CREATE FUNCTION pg_temp.imported(p_did text) RETURNS uuid LANGUAGE sql AS $fn$
  SELECT public.bridge_import_thread('f449b000-0000-0000-0000-000000000002', (SELECT id FROM job449),
      jsonb_build_object('discord_thread_id', p_did, 'name', 'Imported ' || p_did, 'created_at', '2026-11-01T00:00:00Z',
                         'pinned', true))
$fn$;
INSERT INTO t449 VALUES ('unpinned', pg_temp.imported('4490000000000000091'));
SELECT is((SELECT pinned FROM public.threads WHERE id = pg_temp.v('unpinned')), false,
    'an import by a bridge without MANAGE_THREADS takes no pin');
SELECT is((SELECT pinned FROM public.threads WHERE id = pg_temp.v('one')), true, 'and the pinned post keeps it');
SELECT pg_temp.manage_channels(true);
INSERT INTO t449 VALUES ('pinned', pg_temp.imported('4490000000000000092'));
SELECT is((SELECT array_agg(id) FROM public.threads WHERE channel_id = 'f4490000-0000-0000-0000-000000000001' AND pinned),
    ARRAY[pg_temp.v('pinned')], 'with MANAGE_THREADS the imported post takes the pin');
SELECT pg_temp.manage_channels(false);
-- bridge_import_thread sets harmony.history_import for the rest of its transaction.
SELECT set_config('harmony.history_import', '', true);

-- ---------------------------------------------------------------------------
-- post_start_discard
-- ---------------------------------------------------------------------------

UPDATE public.threads SET locked = true WHERE id = pg_temp.v('two');
SELECT is(public.bot_discard_post_start('f449b000-0000-0000-0000-000000000002', pg_temp.v('two')), false,
    'a locked post the bot opened is not discarded');
SELECT is((SELECT count(*)::int FROM public.threads WHERE id = pg_temp.v('two')), 1, 'the post stays');
SELECT is((SELECT count(*)::int FROM public.bot_post_starts WHERE thread_id = pg_temp.v('two')), 0,
    'and leaves the posts awaiting a first message: no sweep or reopen acts on it');
SELECT pg_temp.post('closed', 'Closed', '4490000000000000013');
UPDATE public.threads SET archived = true, archived_at = now() WHERE id = pg_temp.v('closed');
SELECT pg_temp.post('pinned-start', 'Pinned', '4490000000000000016');
UPDATE public.threads SET pinned = false WHERE channel_id = 'f4490000-0000-0000-0000-000000000001';
UPDATE public.threads SET pinned = true WHERE id = pg_temp.v('pinned-start');
SELECT pg_temp.post('renamed', 'Renamed', '4490000000000000014');
UPDATE public.threads SET name = 'Renamed by a moderator' WHERE id = pg_temp.v('renamed');
UPDATE public.bot_post_starts SET opened_at = now() - interval '1 hour'
 WHERE thread_id IN (pg_temp.v('closed'), pg_temp.v('pinned-start'), pg_temp.v('renamed'));
SELECT is(public.bot_sweep_post_starts(600), 1, 'the sweep discards neither a closed post nor a pinned one');
SELECT is((SELECT count(*)::int FROM public.threads WHERE id IN (pg_temp.v('closed'), pg_temp.v('pinned-start'))), 2, 'both stay');
SELECT is(public.bot_reopen_post_start('f449b000-0000-0000-0000-000000000002', 'f4490000-0000-0000-0000-000000000001', pg_temp.v('renamed')),
    pg_temp.v('renamed'), 'a renamed empty post is discarded and reopens');
SELECT is((SELECT name FROM public.threads WHERE id = pg_temp.v('renamed')), 'Renamed by a moderator', 'under the name it was given');
SELECT pg_temp.post('empty', 'Empty', '4490000000000000015');
SELECT is(public.bot_discard_post_start('f449b000-0000-0000-0000-000000000002', pg_temp.v('empty')), true,
    'an untouched empty post is discarded as before');

-- ---------------------------------------------------------------------------
-- A bridged thread whose title AutoMod blocks
-- ---------------------------------------------------------------------------

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT public.update_server_automod_settings('55555555-0000-0000-0000-000000000005',
    '{"enabled": true, "exempt_bots": false}'::jsonb) IS NOT NULL;
SELECT public.upsert_server_automod_rule('55555555-0000-0000-0000-000000000005',
    '{"name": "Words449", "rule_type": "keyword", "config": {"keywords": ["forbidden"]},
      "actions": {"block": true, "alert": false}}'::jsonb) IS NOT NULL;
SELECT tests.clear_authentication();

SELECT pg_temp.post('blocked', 'A forbidden post', '4490000000000000021');
SELECT isnt(pg_temp.v('blocked'), NULL::uuid, 'a bridged post whose title AutoMod blocks opens');
SELECT is((SELECT t.name || '/' || (m.metadata ->> 'thread_name') FROM public.threads t
             JOIN public.messages m ON m.id = t.parent_message_id WHERE t.id = pg_temp.v('blocked')),
    'Thread/Thread', 'under the title Thread, in its notice too');
SELECT is((SELECT args ->> 'name' FROM public.bot_post_starts WHERE thread_id = pg_temp.v('blocked')), 'Thread',
    'and reopens under it');
SELECT is((SELECT count(*)::int || '/' || sum(hits) FROM public.automod_events
            WHERE rule_name = 'Words449' AND details ->> 'author_key' = 'discord:4490000000000009001'),
    '1/1', 'AutoMod records the one block');
SELECT is(public.bot_create_thread('f449b000-0000-0000-0000-000000000002', 'f4490000-0000-0000-0000-000000000001',
        'A forbidden post', p_discord_thread_id => '4490000000000000021'),
    pg_temp.v('blocked'), 'the next create of the Discord thread answers the paired post');
SELECT is((SELECT sum(hits)::int FROM public.automod_events
            WHERE rule_name = 'Words449' AND details ->> 'author_key' = 'discord:4490000000000009001'),
    1, 'and records nothing');
SELECT is(public.bot_create_thread('f449b000-0000-0000-0000-000000000002', '66666666-0000-0000-0000-000000000006',
        'forbidden thread', p_discord_thread_id => '4490000000000000022') IS NOT NULL,
    true, 'a bridged thread of a text channel opens as well');
SELECT is(public.bot_create_thread('f449b000-0000-0000-0000-000000000002', 'f4490000-0000-0000-0000-000000000001',
        'Another forbidden post'), NULL::uuid, 'a bot''s own blocked title still opens nothing');
SELECT is(COALESCE(current_setting('harmony.automod_thread_bot', true), ''), '', 'no title is judged after the calls');

SELECT * FROM finish();
ROLLBACK;
