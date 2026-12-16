-- Discord bridge forum feeds and writes after 20261203200001_forum_bridge_feed.sql.
--
-- Fixture server_1 and #general. Added: a forum with tags question and solved (moderated); bridge420
-- running a Discord bridge on server_1 that pairs the forum and #general, installed with
-- manage_channels as discord_bridge_provision_bot installs it; bot420, a bot with no
-- bridge. Posts one and two and a #general thread are opened by the bridge (paired), post three by
-- bot420 (not paired).

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(60);

INSERT INTO public.channels (id, server_id, name, type)
VALUES ('f4200000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'help', 15),
       ('f4200000-0000-0000-0000-000000000002', '55555555-0000-0000-0000-000000000005', 'ideas', 15);
INSERT INTO public.forum_tags (id, channel_id, name, moderated, position) VALUES
    ('f420a000-0000-0000-0000-000000000001', 'f4200000-0000-0000-0000-000000000001', 'question', false, 0),
    ('f420a000-0000-0000-0000-000000000002', 'f4200000-0000-0000-0000-000000000001', 'solved', true, 1),
    ('f420a000-0000-0000-0000-000000000003', 'f4200000-0000-0000-0000-000000000002', 'wish', false, 0);

INSERT INTO public.bots (id, username, display_name, owner_id, is_public) VALUES
  ('f420b000-0000-0000-0000-000000000001', 'bot420', 'Helper', '11111111-0000-0000-0000-000000000001', false),
  ('f420b000-0000-0000-0000-000000000002', 'bridge420', 'Bridge', '11111111-0000-0000-0000-000000000001', false);
INSERT INTO public.bot_server_permissions (bot_id, server_id, installed_by, is_active, read_messages, send_messages, manage_channels)
VALUES ('f420b000-0000-0000-0000-000000000002', '55555555-0000-0000-0000-000000000005', '11111111-0000-0000-0000-000000000001', true, true, true, true);
INSERT INTO public.discord_bridges (id, server_id, mode, bot_id, discord_guild_id, created_by)
VALUES ('f420d000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'self',
        'f420b000-0000-0000-0000-000000000002', '900000000000000420', '11111111-0000-0000-0000-000000000001');
INSERT INTO public.discord_bridge_channels (bridge_id, harmony_channel_id, discord_channel_id) VALUES
    ('f420d000-0000-0000-0000-000000000001', 'f4200000-0000-0000-0000-000000000001', '4200000000000000001'),
    ('f420d000-0000-0000-0000-000000000001', '66666666-0000-0000-0000-000000000006', '4200000000000000002');

CREATE TEMP TABLE t420 (k text PRIMARY KEY, v uuid);
CREATE FUNCTION pg_temp.v(p_key text) RETURNS uuid LANGUAGE sql STABLE AS $fn$
  SELECT v FROM t420 WHERE k = p_key
$fn$;
CREATE FUNCTION pg_temp.forum_at() RETURNS timestamptz LANGUAGE sql STABLE AS $fn$
  SELECT updated_at FROM public.forum_settings WHERE channel_id = 'f4200000-0000-0000-0000-000000000001'
$fn$;

INSERT INTO t420 VALUES
  ('one', public.bot_create_thread('f420b000-0000-0000-0000-000000000002', 'f4200000-0000-0000-0000-000000000001',
       'Post one', p_discord_thread_id => '4200000000000000011',
       p_applied_tags => ARRAY['f420a000-0000-0000-0000-000000000001']::uuid[])),
  ('two', public.bot_create_thread('f420b000-0000-0000-0000-000000000002', 'f4200000-0000-0000-0000-000000000001',
       'Post two', p_discord_thread_id => '4200000000000000012')),
  ('text', public.bot_create_thread('f420b000-0000-0000-0000-000000000002', '66666666-0000-0000-0000-000000000006',
       'Text thread', p_discord_thread_id => '4200000000000000013')),
  ('three', public.bot_create_thread('f420b000-0000-0000-0000-000000000001', 'f4200000-0000-0000-0000-000000000001',
       'Post three'));

-- ---------------------------------------------------------------------------
-- threads.state_changed_at
-- ---------------------------------------------------------------------------

SELECT is((SELECT state_changed_at FROM public.threads WHERE id = pg_temp.v('one')), NULL,
    'a new thread has no state change');

UPDATE public.threads SET message_count = message_count + 1, last_message_at = now() WHERE id = pg_temp.v('one');
SELECT is((SELECT state_changed_at FROM public.threads WHERE id = pg_temp.v('one')), NULL,
    'a message count change is no state change');

UPDATE public.threads SET state_changed_at = '2100-01-01' WHERE id = pg_temp.v('one');
SELECT is((SELECT state_changed_at FROM public.threads WHERE id = pg_temp.v('one')), NULL,
    'a supplied state_changed_at is replaced');

SELECT set_config('harmony.history_import', 'true', true);
UPDATE public.threads SET archived = true WHERE id = pg_temp.v('one');
SELECT set_config('harmony.history_import', '', true);
SELECT is((SELECT state_changed_at FROM public.threads WHERE id = pg_temp.v('one')), NULL,
    'a history import''s change is not stamped');
UPDATE public.threads SET archived = false, archived_at = NULL WHERE id = pg_temp.v('one');

UPDATE public.threads SET name = 'Post one, renamed' WHERE id = pg_temp.v('one');
SELECT ok((SELECT state_changed_at BETWEEN now() AND clock_timestamp() FROM public.threads WHERE id = pg_temp.v('one')),
    'a rename stamps the thread');

UPDATE public.threads SET state_changed_at = NULL WHERE id = pg_temp.v('two');
UPDATE public.threads SET applied_tags = ARRAY['f420a000-0000-0000-0000-000000000001']::uuid[] WHERE id = pg_temp.v('two');
SELECT isnt((SELECT state_changed_at FROM public.threads WHERE id = pg_temp.v('two')), NULL,
    'a tag change stamps the thread');

-- ---------------------------------------------------------------------------
-- forum_settings.updated_at
-- ---------------------------------------------------------------------------

CREATE TEMP TABLE t420_at (k text PRIMARY KEY, at timestamptz);
INSERT INTO t420_at VALUES ('before-insert', pg_temp.forum_at());
INSERT INTO public.forum_tags (channel_id, name, position) VALUES ('f4200000-0000-0000-0000-000000000001', 'spare', 9);
SELECT ok(pg_temp.forum_at() > (SELECT at FROM t420_at WHERE k = 'before-insert'), 'a new tag moves the forum''s updated_at');
INSERT INTO t420_at VALUES ('before-update', pg_temp.forum_at());
UPDATE public.forum_tags SET emoji = '🧪' WHERE name = 'spare' AND channel_id = 'f4200000-0000-0000-0000-000000000001';
SELECT ok(pg_temp.forum_at() > (SELECT at FROM t420_at WHERE k = 'before-update'), 'a changed tag moves it');
INSERT INTO t420_at VALUES ('before-delete', pg_temp.forum_at());
DELETE FROM public.forum_tags WHERE name = 'spare' AND channel_id = 'f4200000-0000-0000-0000-000000000001';
SELECT ok(pg_temp.forum_at() > (SELECT at FROM t420_at WHERE k = 'before-delete'), 'a deleted tag moves it');
INSERT INTO t420_at VALUES ('before-settings', pg_temp.forum_at());
UPDATE public.forum_settings SET require_tag = true, updated_at = '2000-01-01'
 WHERE channel_id = 'f4200000-0000-0000-0000-000000000001';
SELECT ok(pg_temp.forum_at() > (SELECT at FROM t420_at WHERE k = 'before-settings'),
    'any settings write moves it, whatever updated_at it supplies');

-- ---------------------------------------------------------------------------
-- bot_update_thread
-- ---------------------------------------------------------------------------

SELECT is(public.bot_update_thread('f420b000-0000-0000-0000-000000000002', pg_temp.v('one'), '{"locked": true}'),
    pg_temp.v('one'), 'the bridge locks a post it paired');
SELECT is((SELECT locked FROM public.threads WHERE id = pg_temp.v('one')), true, 'and the post is locked');

SELECT public.bot_update_thread('f420b000-0000-0000-0000-000000000002', pg_temp.v('one'), '{"archived": true}');
SELECT isnt((SELECT archived_at FROM public.threads WHERE id = pg_temp.v('one') AND archived), NULL,
    'closing a post stamps archived_at');
SELECT public.bot_update_thread('f420b000-0000-0000-0000-000000000002', pg_temp.v('one'), '{"archived": false}');
SELECT is((SELECT archived_at FROM public.threads WHERE id = pg_temp.v('one') AND NOT archived), NULL,
    'reopening it clears archived_at');

SELECT public.bot_update_thread('f420b000-0000-0000-0000-000000000002', pg_temp.v('one'), '{"pinned": true}');
SELECT public.bot_update_thread('f420b000-0000-0000-0000-000000000002', pg_temp.v('two'), '{"pinned": true}');
SELECT results_eq(
    $q$SELECT id, pinned FROM public.threads WHERE id IN (pg_temp.v('one'), pg_temp.v('two')) ORDER BY name$q$,
    $q$VALUES (pg_temp.v('one'), false), (pg_temp.v('two'), true)$q$,
    'pinning a post unpins the forum''s other one');

SELECT public.bot_update_thread('f420b000-0000-0000-0000-000000000002', pg_temp.v('one'),
    '{"applied_tags": ["f420a000-0000-0000-0000-000000000002", "f420a000-0000-0000-0000-000000000001", "f420a000-0000-0000-0000-000000000002"], "name": "  Post one again  "}');
SELECT results_eq(
    $q$SELECT applied_tags, name FROM public.threads WHERE id = pg_temp.v('one')$q$,
    $q$VALUES (ARRAY['f420a000-0000-0000-0000-000000000002', 'f420a000-0000-0000-0000-000000000001']::uuid[], 'Post one again')$q$,
    'the bridge sets tags, moderated ones too, in order without repeats, and a trimmed name');

SELECT throws_like(
    $q$SELECT public.bot_update_thread('f420b000-0000-0000-0000-000000000002', pg_temp.v('one'),
         jsonb_build_object('applied_tags', to_jsonb(ARRAY(SELECT gen_random_uuid()::text FROM generate_series(1, 6)))))$q$,
    'FORUM_TAG_LIMIT%', 'at most 5 tags');
SELECT throws_like(
    $q$SELECT public.bot_update_thread('f420b000-0000-0000-0000-000000000002', pg_temp.v('one'),
         '{"applied_tags": ["f420a000-0000-0000-0000-000000000003"]}')$q$,
    'FORUM_TAG_UNKNOWN%', 'only tags of the post''s forum');
SELECT throws_like(
    $q$SELECT public.bot_update_thread('f420b000-0000-0000-0000-000000000002', pg_temp.v('text'), '{"pinned": true}')$q$,
    'THREAD_NOT_FORUM_POST%', 'a thread outside a forum is not pinned');
SELECT lives_ok(
    $q$SELECT public.bot_update_thread('f420b000-0000-0000-0000-000000000002', pg_temp.v('text'), '{"locked": true, "name": "Locked text"}')$q$,
    'a thread outside a forum is locked and renamed');
SELECT throws_like(
    $q$SELECT public.bot_update_thread('f420b000-0000-0000-0000-000000000001', pg_temp.v('one'), '{"locked": false}')$q$,
    'BRIDGE_THREAD_NOT_PAIRED%', 'another bot changes no bridged thread');
SELECT throws_like(
    $q$SELECT public.bot_update_thread('f420b000-0000-0000-0000-000000000002', pg_temp.v('three'), '{"locked": true}')$q$,
    'BRIDGE_THREAD_NOT_PAIRED%', 'the bridge changes no thread it did not pair');
SELECT throws_ok(
    $q$SELECT public.bot_update_thread('f420b000-0000-0000-0000-000000000002', pg_temp.v('one'), '{"created_by": null}')$q$,
    '22023', 'Unknown thread field created_by', 'other fields are refused');
SELECT throws_ok(
    $q$SELECT public.bot_update_thread('f420b000-0000-0000-0000-000000000002', pg_temp.v('one'), '{"name": "   "}')$q$,
    '22023', 'Thread name must be 1 to 100 characters', 'a blank name is refused');

-- Auto-archive duration: a bridged thread keeps its Discord thread's.
INSERT INTO t420 VALUES ('long', public.bot_create_thread('f420b000-0000-0000-0000-000000000002',
    '66666666-0000-0000-0000-000000000006', 'Long thread', p_discord_thread_id => '4200000000000000014',
    p_auto_archive_duration => 10080));
SELECT results_eq(
    $q$SELECT auto_archive_duration FROM public.threads WHERE id IN (pg_temp.v('long'), pg_temp.v('two')) ORDER BY name$q$,
    $q$VALUES (10080), (1440)$q$,
    'bot_create_thread keeps the Discord thread''s auto-archive duration, 1440 without one');
SELECT throws_ok(
    $q$SELECT public.bot_create_thread('f420b000-0000-0000-0000-000000000002', '66666666-0000-0000-0000-000000000006',
         'Odd', p_discord_thread_id => '4200000000000000015', p_auto_archive_duration => 30)$q$,
    '22023', 'auto_archive_duration must be 60, 1440, 4320 or 10080', 'and takes only Discord''s four');
INSERT INTO t420_at SELECT 'text-stamp', state_changed_at FROM public.threads WHERE id = pg_temp.v('text');
SELECT public.bot_update_thread('f420b000-0000-0000-0000-000000000002', pg_temp.v('text'), '{"auto_archive_duration": 4320}');
SELECT results_eq(
    $q$SELECT auto_archive_duration,
              state_changed_at > COALESCE((SELECT at FROM t420_at WHERE k = 'text-stamp'), '-infinity')
         FROM public.threads WHERE id = pg_temp.v('text')$q$,
    $q$VALUES (4320, true)$q$,
    'bot_update_thread changes the duration, which feeds THREAD_UPDATE');
SELECT throws_ok(
    $q$SELECT public.bot_update_thread('f420b000-0000-0000-0000-000000000002', pg_temp.v('text'), '{"auto_archive_duration": "60"}')$q$,
    '22023', 'auto_archive_duration must be 60, 1440, 4320 or 10080', 'a duration is a number');
SELECT throws_ok(
    $q$SELECT public.bot_update_thread('f420b000-0000-0000-0000-000000000002', pg_temp.v('text'), '{"auto_archive_duration": 45}')$q$,
    '22023', 'auto_archive_duration must be 60, 1440, 4320 or 10080', 'one of Discord''s four');

-- ---------------------------------------------------------------------------
-- bot_save_forum_tag, bot_delete_forum_tag
-- ---------------------------------------------------------------------------

SELECT results_eq(
    $q$SELECT name, emoji, moderated, position FROM public.bot_save_forum_tag('f420b000-0000-0000-0000-000000000002',
         'f4200000-0000-0000-0000-000000000001', NULL, '{"name": "Docs", "emoji": "📄"}')$q$,
    $q$VALUES ('Docs'::text, '📄'::text, false, 2)$q$,
    'the bridge adds a tag after the others');
SELECT throws_like(
    $q$SELECT public.bot_save_forum_tag('f420b000-0000-0000-0000-000000000002', 'f4200000-0000-0000-0000-000000000001',
         NULL, '{"name": "QUESTION"}')$q$,
    'FORUM_TAG_DUPLICATE%', 'tag names are unique regardless of case');
SELECT results_eq(
    $q$SELECT name, moderated FROM public.bot_save_forum_tag('f420b000-0000-0000-0000-000000000002',
         'f4200000-0000-0000-0000-000000000001', 'f420a000-0000-0000-0000-000000000002', '{"name": "Answered", "moderated": false}')$q$,
    $q$VALUES ('Answered'::text, false)$q$,
    'the bridge renames a tag and changes its moderation');
SELECT throws_like(
    $q$SELECT public.bot_save_forum_tag('f420b000-0000-0000-0000-000000000002', 'f4200000-0000-0000-0000-000000000001',
         'f420a000-0000-0000-0000-000000000002', '{"name": "docs"}')$q$,
    'FORUM_TAG_DUPLICATE%', 'a rename onto another tag''s name is refused');
SELECT throws_like(
    $q$SELECT public.bot_save_forum_tag('f420b000-0000-0000-0000-000000000002', 'f4200000-0000-0000-0000-000000000001',
         NULL, '{"name": "Smile", "emoji": "two words"}')$q$,
    'FORUM_TAG_EMOJI%', 'an emoji with whitespace is refused');
SELECT throws_like(
    $q$SELECT public.bot_save_forum_tag('f420b000-0000-0000-0000-000000000001', 'f4200000-0000-0000-0000-000000000001',
         NULL, '{"name": "Mine"}')$q$,
    'BRIDGE_CHANNEL_NOT_PAIRED%', 'a bot without a bridge pairing the forum changes no tag');
SELECT throws_like(
    $q$SELECT public.bot_save_forum_tag('f420b000-0000-0000-0000-000000000002', 'f4200000-0000-0000-0000-000000000002',
         NULL, '{"name": "Mine"}')$q$,
    'BRIDGE_CHANNEL_NOT_PAIRED%', 'nor the tags of a forum its bridge does not pair');
SELECT throws_ok(
    $q$SELECT public.bot_save_forum_tag('f420b000-0000-0000-0000-000000000002', '66666666-0000-0000-0000-000000000006',
         NULL, '{"name": "Mine"}')$q$,
    '22023', 'Channel is not a forum', 'a text channel has no tags');

INSERT INTO public.forum_tags (channel_id, name, position)
SELECT 'f4200000-0000-0000-0000-000000000001', 'filler ' || g, 10 + g FROM generate_series(1, 17) g;
SELECT throws_like(
    $q$SELECT public.bot_save_forum_tag('f420b000-0000-0000-0000-000000000002', 'f4200000-0000-0000-0000-000000000001',
         NULL, '{"name": "One too many"}')$q$,
    'FORUM_TAGS_LIMIT%', 'a forum holds at most 20 tags');

SELECT is(public.bot_delete_forum_tag('f420b000-0000-0000-0000-000000000002', 'f4200000-0000-0000-0000-000000000001',
    'f420a000-0000-0000-0000-000000000001'), true, 'the bridge deletes a tag');
SELECT is((SELECT applied_tags FROM public.threads WHERE id = pg_temp.v('one')),
    ARRAY['f420a000-0000-0000-0000-000000000002']::uuid[], 'and posts lose it');
SELECT is(public.bot_delete_forum_tag('f420b000-0000-0000-0000-000000000002', 'f4200000-0000-0000-0000-000000000001',
    'f420a000-0000-0000-0000-000000000001'), false, 'a tag already gone answers false');

-- ---------------------------------------------------------------------------
-- bot_update_forum_settings
-- ---------------------------------------------------------------------------

SELECT lives_ok(
    $q$SELECT public.bot_update_forum_settings('f420b000-0000-0000-0000-000000000002', 'f4200000-0000-0000-0000-000000000001',
         '{"require_tag": false, "default_sort": "creation", "default_layout": "gallery", "default_reaction_emoji": "👍"}')$q$,
    'the bridge sets the forum''s settings');
SELECT results_eq(
    $q$SELECT require_tag, default_sort, default_layout, default_reaction_emoji
         FROM public.forum_settings WHERE channel_id = 'f4200000-0000-0000-0000-000000000001'$q$,
    $q$VALUES (false, 'creation'::text, 'gallery'::text, '👍'::text)$q$,
    'and they are stored');
SELECT throws_like(
    $q$SELECT public.bot_update_forum_settings('f420b000-0000-0000-0000-000000000002', 'f4200000-0000-0000-0000-000000000001',
         '{"default_sort": "random"}')$q$,
    'FORUM_SETTING_INVALID%', 'a value a setting does not take is refused');
SELECT throws_like(
    $q$SELECT public.bot_update_forum_settings('f420b000-0000-0000-0000-000000000001', 'f4200000-0000-0000-0000-000000000001',
         '{"require_tag": true}')$q$,
    'BRIDGE_CHANNEL_NOT_PAIRED%', 'a bot without a bridge pairing the forum sets nothing');

-- ---------------------------------------------------------------------------
-- bridge_import_thread: forum posts
-- ---------------------------------------------------------------------------

UPDATE public.instance_config SET config_value = '"self_run"' WHERE config_key = 'bridge_history_import';
SELECT count(*) FROM public.discord_bridge_import_start_internal('f420d000-0000-0000-0000-000000000001', NULL, 'discord', NULL);
CREATE TEMP TABLE job420 AS
SELECT i.id, i.harmony_channel_id FROM public.discord_bridge_imports i WHERE i.bridge_id = 'f420d000-0000-0000-0000-000000000001';
-- One job of a bridge runs at a time: the forum's first, #general's after it.
SELECT public.discord_bridge_import_update('f420d000-0000-0000-0000-000000000001', id, '{"state": "running"}')
  FROM job420 WHERE harmony_channel_id = 'f4200000-0000-0000-0000-000000000001';
CREATE FUNCTION pg_temp.import_thread(p_channel uuid, p_thread jsonb) RETURNS uuid LANGUAGE sql AS $fn$
  SELECT public.bridge_import_thread('f420b000-0000-0000-0000-000000000002',
    (SELECT id FROM job420 WHERE harmony_channel_id = p_channel), p_thread)
$fn$;
CREATE FUNCTION pg_temp.post(p_did text, p_extra jsonb) RETURNS jsonb LANGUAGE sql AS $fn$
  SELECT jsonb_build_object('discord_thread_id', p_did, 'name', 'Imported ' || p_did, 'created_at', '2026-11-01T00:00:00Z',
    'starter_discord_message_id', p_did, 'starter_discord_user_id', '4200000000000000500',
    'archived', true, 'locked', true) || p_extra
$fn$;

INSERT INTO t420 SELECT 'imported', pg_temp.import_thread('f4200000-0000-0000-0000-000000000001', pg_temp.post('4200000000000000099',
  '{"applied_tags": ["f420a000-0000-0000-0000-000000000002", "f420a000-0000-0000-0000-000000000003"], "pinned": true}'));
SELECT results_eq(
    $q$SELECT t.applied_tags, t.pinned, t.archived, t.locked, (m.metadata ->> 'standalone')::boolean
         FROM public.threads t JOIN public.messages m ON m.id = t.parent_message_id WHERE t.id = pg_temp.v('imported')$q$,
    $q$VALUES (ARRAY['f420a000-0000-0000-0000-000000000002']::uuid[], true, true, true, true)$q$,
    'an imported forum post keeps its forum''s tags, its pin, close and lock, and stands alone');
SELECT is((SELECT pinned FROM public.threads WHERE id = pg_temp.v('two')), false,
    'the post pinned before loses the pin');
SELECT is((SELECT state_changed_at FROM public.threads WHERE id = pg_temp.v('imported')), NULL,
    'an import feeds no THREAD_UPDATE');
SELECT throws_like(
    $q$SELECT pg_temp.import_thread('f4200000-0000-0000-0000-000000000001', pg_temp.post('4200000000000000098',
         jsonb_build_object('applied_tags', to_jsonb(ARRAY(SELECT gen_random_uuid()::text FROM generate_series(1, 6))))))$q$,
    'invalid_thread%', 'more than 5 tags make the thread invalid');
SELECT public.discord_bridge_import_update('f420d000-0000-0000-0000-000000000001', id, '{"state": "paused"}')
  FROM job420 WHERE harmony_channel_id = 'f4200000-0000-0000-0000-000000000001';
SELECT public.discord_bridge_import_update('f420d000-0000-0000-0000-000000000001', id, '{"state": "running"}')
  FROM job420 WHERE harmony_channel_id = '66666666-0000-0000-0000-000000000006';
INSERT INTO t420 SELECT 'imported-text', pg_temp.import_thread('66666666-0000-0000-0000-000000000006',
  pg_temp.post('4200000000000000097', '{"applied_tags": ["f420a000-0000-0000-0000-000000000002"], "pinned": true}'));
SELECT results_eq(
    $q$SELECT t.applied_tags, t.pinned FROM public.threads t WHERE t.id = pg_temp.v('imported-text')$q$,
    $q$VALUES ('{}'::uuid[], false)$q$,
    'a thread imported into a text channel takes neither tags nor a pin');

-- Idle time. Open threads: week (10080 minutes) and day (1440) last active 3 days ago on Discord;
-- reopened (1440) last active an hour ago, its newest message 10 days old.
CREATE FUNCTION pg_temp.open_thread(p_did text, p_duration int, p_active interval) RETURNS jsonb LANGUAGE sql AS $fn$
  SELECT pg_temp.post(p_did, jsonb_build_object('archived', false, 'locked', false, 'auto_archive_duration', p_duration,
    'created_at', now() - interval '20 days', 'last_active_at', now() - p_active))
$fn$;
INSERT INTO t420 SELECT 'week', pg_temp.import_thread('66666666-0000-0000-0000-000000000006',
  pg_temp.open_thread('4200000000000000096', 10080, interval '3 days'));
INSERT INTO t420 SELECT 'day', pg_temp.import_thread('66666666-0000-0000-0000-000000000006',
  pg_temp.open_thread('4200000000000000095', 1440, interval '3 days'));
INSERT INTO t420 SELECT 'reopened', pg_temp.import_thread('66666666-0000-0000-0000-000000000006',
  pg_temp.open_thread('4200000000000000094', 1440, interval '1 hour'));
SELECT count(*) FROM public.bridge_import_messages('f420b000-0000-0000-0000-000000000002',
  (SELECT id FROM job420 WHERE harmony_channel_id = '66666666-0000-0000-0000-000000000006'),
  jsonb_build_array(jsonb_build_object('discord_message_id', '4200000000000000194', 'thread_id', pg_temp.v('reopened'),
    'created_at', now() - interval '10 days', 'content', '[{"type": "text", "text": "old reply"}]'::jsonb,
    'discord_user', '{"id": "4200000000000000501", "username": "dana"}'::jsonb)));
SELECT results_eq(
    $q$SELECT auto_archive_duration FROM public.threads WHERE id IN (pg_temp.v('week'), pg_temp.v('day')) ORDER BY auto_archive_duration$q$,
    $q$VALUES (1440), (10080)$q$,
    'an imported thread keeps its Discord thread''s auto-archive duration');
SELECT ok((SELECT last_message_at > now() - interval '2 hours' AND message_count = 1 FROM public.threads WHERE id = pg_temp.v('reopened')),
    'an open thread idles from its Discord activity; an older imported reply leaves that time');
-- auto_archive_threads sweeps at most once a minute; pg_cron's thread-idle-sweep can run within that minute.
DELETE FROM public.thread_idle_sweep;
SELECT public.auto_archive_threads();
SELECT results_eq(
    $q$SELECT archived FROM public.threads WHERE id IN (pg_temp.v('week'), pg_temp.v('day'), pg_temp.v('reopened'))
       ORDER BY array_position(ARRAY[pg_temp.v('week'), pg_temp.v('day'), pg_temp.v('reopened')], id)$q$,
    $q$VALUES (false), (true), (false)$q$,
    'auto_archive_threads() leaves open what Discord shows open and closes a thread idle past its duration');
INSERT INTO t420 SELECT 'closed-old', pg_temp.import_thread('66666666-0000-0000-0000-000000000006',
  pg_temp.post('4200000000000000093', jsonb_build_object('last_active_at', now())));
SELECT is((SELECT last_message_at FROM public.threads WHERE id = pg_temp.v('closed-old')), NULL,
    'a closed thread takes no last_active_at');
SELECT throws_like(
    $q$SELECT pg_temp.import_thread('66666666-0000-0000-0000-000000000006', pg_temp.post('4200000000000000092', '{"auto_archive_duration": 45}'))$q$,
    'invalid_thread%', 'an auto-archive duration Discord does not use makes the thread invalid');
SELECT throws_like(
    $q$SELECT pg_temp.import_thread('66666666-0000-0000-0000-000000000006', pg_temp.post('4200000000000000091', '{"auto_archive_duration": "1440"}'))$q$,
    'invalid_thread%', 'and so does one that is not a number');

-- ---------------------------------------------------------------------------
-- Copies and grants
-- ---------------------------------------------------------------------------

UPDATE public.servers SET is_local_server = false WHERE id = '55555555-0000-0000-0000-000000000005';
SELECT throws_like(
    $q$SELECT public.bot_update_thread('f420b000-0000-0000-0000-000000000002', pg_temp.v('one'), '{"locked": false}')$q$,
    'FORUM_REMOTE%', 'a copy''s thread follows its host');
SELECT throws_like(
    $q$SELECT public.bot_save_forum_tag('f420b000-0000-0000-0000-000000000002', 'f4200000-0000-0000-0000-000000000001',
         NULL, '{"name": "Remote"}')$q$,
    'FORUM_REMOTE%', 'and so do its tags');
SELECT throws_like(
    $q$SELECT public.bot_update_forum_settings('f420b000-0000-0000-0000-000000000002', 'f4200000-0000-0000-0000-000000000001',
         '{"require_tag": true}')$q$,
    'FORUM_REMOTE%', 'and its settings');

SELECT ok(NOT has_function_privilege('authenticated', 'public.bot_update_thread(uuid, uuid, jsonb)', 'EXECUTE')
      AND NOT has_function_privilege('authenticated', 'public.bot_save_forum_tag(uuid, uuid, uuid, jsonb)', 'EXECUTE')
      AND NOT has_function_privilege('anon', 'public.bot_delete_forum_tag(uuid, uuid, uuid)', 'EXECUTE')
      AND NOT has_function_privilege('authenticated', 'public.bot_update_forum_settings(uuid, uuid, jsonb)', 'EXECUTE')
      AND has_function_privilege('service_role', 'public.bot_update_thread(uuid, uuid, jsonb)', 'EXECUTE'),
    'only the service role runs the bridge writes');

SELECT * FROM finish();
ROLLBACK;
