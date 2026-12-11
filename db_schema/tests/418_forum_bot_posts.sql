-- Bots and webhooks in forums after 20261203100002_forum_bot_posts.sql.
--
-- Fixture server_1: alice owns it, bob is a member. Added: a forum with tags question and
-- solved (moderated); webhooks on the forum and on #general; bot418, and bridge418 running a
-- Discord bridge on server_1; a keyword AutoMod rule that blocks "forbidden" and covers bots.

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(30);

INSERT INTO public.channels (id, server_id, name, type)
VALUES ('f4180000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'help', 15);
INSERT INTO public.forum_tags (id, channel_id, name, moderated, position) VALUES
    ('f418a000-0000-0000-0000-000000000001', 'f4180000-0000-0000-0000-000000000001', 'question', false, 0),
    ('f418a000-0000-0000-0000-000000000002', 'f4180000-0000-0000-0000-000000000001', 'solved', true, 1);

INSERT INTO public.bots (id, username, display_name, owner_id, is_public) VALUES
  ('f418b000-0000-0000-0000-000000000001', 'bot418', 'Helper', '11111111-0000-0000-0000-000000000001', false),
  ('f418b000-0000-0000-0000-000000000002', 'bridge418', 'Bridge', '11111111-0000-0000-0000-000000000001', false);
INSERT INTO public.discord_bridges (id, server_id, mode, bot_id, discord_guild_id, created_by)
VALUES ('f418d000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'self',
        'f418b000-0000-0000-0000-000000000002', '900000000000000418', '11111111-0000-0000-0000-000000000001');

UPDATE public.server_automod_settings SET exempt_bots = false
 WHERE server_id = '55555555-0000-0000-0000-000000000005';
INSERT INTO public.server_automod_rules (server_id, name, rule_type, enabled, config, actions, position)
VALUES ('55555555-0000-0000-0000-000000000005', 'No forbidden', 'keyword', true,
        public.automod_canonical_config('keyword', '{"keywords": ["forbidden"]}'::jsonb),
        public.automod_canonical_actions('{"block": true}'::jsonb), 0);

CREATE TEMP TABLE t418 (k text PRIMARY KEY, v jsonb);
GRANT ALL ON t418 TO authenticated, service_role;

CREATE FUNCTION pg_temp.h(p_token text) RETURNS text LANGUAGE sql IMMUTABLE AS $fn$
  SELECT encode(extensions.digest(convert_to(p_token, 'UTF8'), 'sha256'), 'hex')
$fn$;
CREATE FUNCTION pg_temp.v(p_key text) RETURNS jsonb LANGUAGE sql STABLE AS $fn$
  SELECT v FROM t418 WHERE k = p_key
$fn$;
GRANT EXECUTE ON FUNCTION pg_temp.h(text), pg_temp.v(text) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Webhooks
-- ---------------------------------------------------------------------------

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok(
    $q$INSERT INTO t418 SELECT 'forum-hook', public.create_channel_webhook('f4180000-0000-0000-0000-000000000001', 'Tracker')$q$,
    'a forum takes a webhook');
INSERT INTO t418 SELECT 'text-hook', public.create_channel_webhook('66666666-0000-0000-0000-000000000006', 'Feed');
SELECT tests.clear_authentication();

-- execute_channel_webhook runs as postgres: the definer ignores its caller.
SELECT throws_like(
    $q$SELECT public.execute_channel_webhook((pg_temp.v('forum-hook') ->> 'id')::uuid,
         pg_temp.h(pg_temp.v('forum-hook') ->> 'token'), 'hello')$q$,
    'WEBHOOK_FORUM_THREAD_REQUIRED%', 'a forum message needs a thread_name or a thread_id');
SELECT throws_like(
    $q$SELECT public.execute_channel_webhook((pg_temp.v('forum-hook') ->> 'id')::uuid,
         pg_temp.h(pg_temp.v('forum-hook') ->> 'token'), 'hello',
         p_thread_id => gen_random_uuid(), p_thread_name => 'Both')$q$,
    'WEBHOOK_FORUM_THREAD_CONFLICT%', 'but not both');
SELECT throws_like(
    $q$SELECT public.execute_channel_webhook((pg_temp.v('text-hook') ->> 'id')::uuid,
         pg_temp.h(pg_temp.v('text-hook') ->> 'token'), 'hello', p_thread_name => 'Elsewhere')$q$,
    'WEBHOOK_THREAD_NAME_FORUM_ONLY%', 'a text channel''s webhook opens no thread');
SELECT throws_like(
    $q$SELECT public.execute_channel_webhook((pg_temp.v('forum-hook') ->> 'id')::uuid,
         pg_temp.h(pg_temp.v('forum-hook') ->> 'token'), 'hello', p_thread_name => repeat('x', 101))$q$,
    'WEBHOOK_INVALID_THREAD_NAME%', 'a title past 100 characters is refused');
SELECT throws_like(
    $q$SELECT public.execute_channel_webhook((pg_temp.v('forum-hook') ->> 'id')::uuid,
         pg_temp.h(pg_temp.v('forum-hook') ->> 'token'), 'hello', p_thread_name => 'Solved already',
         p_applied_tags => ARRAY['f418a000-0000-0000-0000-000000000002']::uuid[])$q$,
    'FORUM_TAG_MODERATED%', 'a webhook applies no moderated tag');

UPDATE public.forum_settings SET require_tag = true WHERE channel_id = 'f4180000-0000-0000-0000-000000000001';
SELECT throws_like(
    $q$SELECT public.execute_channel_webhook((pg_temp.v('forum-hook') ->> 'id')::uuid,
         pg_temp.h(pg_temp.v('forum-hook') ->> 'token'), 'hello', p_thread_name => 'Untagged')$q$,
    'FORUM_TAG_REQUIRED%', 'a forum requiring a tag refuses an untagged post');

SELECT lives_ok(
    $q$INSERT INTO t418 SELECT 'post', public.execute_channel_webhook((pg_temp.v('forum-hook') ->> 'id')::uuid,
         pg_temp.h(pg_temp.v('forum-hook') ->> 'token'), 'Build 42 failed', p_username => 'CI',
         p_thread_name => '  Build 42  ', p_applied_tags => ARRAY['f418a000-0000-0000-0000-000000000001']::uuid[])$q$,
    'thread_name opens a post');
UPDATE public.forum_settings SET require_tag = false WHERE channel_id = 'f4180000-0000-0000-0000-000000000001';

SELECT is(
    (SELECT name || ' ' || applied_tags::text || ' ' || (created_by IS NULL)::text
       FROM public.threads WHERE id = (pg_temp.v('post') ->> 'thread_id')::uuid),
    'Build 42 {f418a000-0000-0000-0000-000000000001} true',
    'the post has its title and tags and no author profile');
SELECT is(
    (SELECT m.metadata ->> 'actor_name'
       FROM public.threads t JOIN public.messages m ON m.id = t.parent_message_id
      WHERE t.id = (pg_temp.v('post') ->> 'thread_id')::uuid AND m.is_system AND (m.metadata ->> 'standalone')::boolean),
    'CI', 'its notice names the webhook as sent');
SELECT is(
    (SELECT array_agg((content -> 0 ->> 'text') || ' ' || (bot_id = (SELECT bot_id FROM public.channel_webhooks
                                                                      WHERE id = (pg_temp.v('forum-hook') ->> 'id')::uuid))::text)
       FROM public.messages WHERE thread_id = (pg_temp.v('post') ->> 'thread_id')::uuid),
    ARRAY['Build 42 failed true'], 'its first message is the webhook''s');
SELECT is(pg_temp.v('post') ->> 'id',
          (SELECT id::text FROM public.messages WHERE thread_id = (pg_temp.v('post') ->> 'thread_id')::uuid),
          'the result names the message and its thread');

SELECT lives_ok(
    $q$INSERT INTO t418 SELECT 'reply', public.execute_channel_webhook((pg_temp.v('forum-hook') ->> 'id')::uuid,
         pg_temp.h(pg_temp.v('forum-hook') ->> 'token'), 'Build 43 passed',
         p_thread_id => (pg_temp.v('post') ->> 'thread_id')::uuid)$q$,
    'thread_id posts in the post');
SELECT is(
    (SELECT count(*)::int FROM public.messages WHERE thread_id = (pg_temp.v('post') ->> 'thread_id')::uuid),
    2, 'the post holds both messages');
-- One transaction gives every row the same now(); the reply comes after the starter.
UPDATE public.messages SET created_at = now() + interval '1 minute' WHERE id = (pg_temp.v('reply') ->> 'id')::uuid;

SELECT throws_like(
    $q$SELECT public.execute_channel_webhook((pg_temp.v('forum-hook') ->> 'id')::uuid,
         pg_temp.h(pg_temp.v('forum-hook') ->> 'token'), 'Build failed: forbidden', p_thread_name => 'Blocked')$q$,
    'AUTOMOD_BLOCKED%', 'AutoMod refusing the first message refuses the post');
SELECT is(
    (SELECT count(*)::int FROM public.threads WHERE channel_id = 'f4180000-0000-0000-0000-000000000001' AND name = 'Blocked'),
    0, 'and leaves no post');

-- A thread of #general for the text channel's webhook.
SET LOCAL ROLE service_role;
INSERT INTO t418 SELECT 'general-thread', to_jsonb(public.bot_create_thread(
    'f418b000-0000-0000-0000-000000000001', '66666666-0000-0000-0000-000000000006', 'Deploys'));
RESET ROLE;

SELECT throws_like(
    $q$SELECT public.execute_channel_webhook((pg_temp.v('forum-hook') ->> 'id')::uuid,
         pg_temp.h(pg_temp.v('forum-hook') ->> 'token'), 'hello',
         p_thread_id => (pg_temp.v('general-thread') #>> '{}')::uuid)$q$,
    'WEBHOOK_UNKNOWN_THREAD%', 'thread_id of another channel''s thread is unknown');
SELECT lives_ok(
    $q$SELECT public.execute_channel_webhook((pg_temp.v('text-hook') ->> 'id')::uuid,
         pg_temp.h(pg_temp.v('text-hook') ->> 'token'), 'Deployed',
         p_thread_id => (pg_temp.v('general-thread') #>> '{}')::uuid)$q$,
    'a text channel''s webhook posts in one of its threads');

UPDATE public.threads SET locked = true WHERE id = (pg_temp.v('post') ->> 'thread_id')::uuid;
SELECT throws_like(
    $q$SELECT public.execute_channel_webhook((pg_temp.v('forum-hook') ->> 'id')::uuid,
         pg_temp.h(pg_temp.v('forum-hook') ->> 'token'), 'Build 44',
         p_thread_id => (pg_temp.v('post') ->> 'thread_id')::uuid)$q$,
    'WEBHOOK_THREAD_LOCKED%', 'a locked post refuses the webhook');
UPDATE public.threads SET locked = false WHERE id = (pg_temp.v('post') ->> 'thread_id')::uuid;

-- ---------------------------------------------------------------------------
-- Bots
-- ---------------------------------------------------------------------------

-- As postgres: bot_create_thread is a definer, and the trigger refuses whoever inserts.
SELECT lives_ok(
    $q$INSERT INTO t418 SELECT 'bot-post', to_jsonb(public.bot_create_thread(
         'f418b000-0000-0000-0000-000000000001', 'f4180000-0000-0000-0000-000000000001', 'Release 2.0',
         p_applied_tags => ARRAY['f418a000-0000-0000-0000-000000000001']::uuid[]))$q$,
    'a bot opens a forum post');
SELECT throws_like(
    $q$SELECT public.bot_create_thread('f418b000-0000-0000-0000-000000000001', 'f4180000-0000-0000-0000-000000000001',
         'Solved', p_applied_tags => ARRAY['f418a000-0000-0000-0000-000000000002']::uuid[])$q$,
    'FORUM_TAG_MODERATED%', 'a bot applies no moderated tag');
SELECT throws_ok(
    $q$SELECT public.bot_create_thread('f418b000-0000-0000-0000-000000000001', 'f4180000-0000-0000-0000-000000000001',
         'On a notice', (SELECT parent_message_id FROM public.threads WHERE id = (pg_temp.v('post') ->> 'thread_id')::uuid))$q$,
    '22023', 'A forum post opens without a parent message', 'a forum post has no parent message');
SELECT lives_ok(
    $q$INSERT INTO t418 SELECT 'bridged', to_jsonb(public.bot_create_thread(
         'f418b000-0000-0000-0000-000000000002', 'f4180000-0000-0000-0000-000000000001', 'Fixed upstream',
         p_discord_thread_id => '4180000000000000001',
         p_applied_tags => ARRAY['f418a000-0000-0000-0000-000000000002', gen_random_uuid()]::uuid[]))$q$,
    'a bridge opens a post with the tags its platform applied');
SELECT throws_ok(
    $q$INSERT INTO public.messages (channel_id, bot_id, content)
       VALUES ('f4180000-0000-0000-0000-000000000001', 'f418b000-0000-0000-0000-000000000001',
               '[{"type": "text", "text": "outside"}]'::jsonb)$q$,
    '42501', 'a forum takes messages in its posts', 'a bot''s message outside a post is refused');

SELECT is(
    (SELECT applied_tags::text || ' ' || (created_by IS NULL)::text || ' ' || (parent_message_id IS NOT NULL)::text
       FROM public.threads WHERE id = (pg_temp.v('bot-post') #>> '{}')::uuid),
    '{f418a000-0000-0000-0000-000000000001} true true', 'the bot''s post has its tags and its notice');
SELECT is(
    (SELECT applied_tags FROM public.threads WHERE id = (pg_temp.v('bridged') #>> '{}')::uuid),
    ARRAY['f418a000-0000-0000-0000-000000000002']::uuid[], 'the bridged post keeps the moderated tag, not the unknown one');
SELECT is(
    (SELECT thread_id FROM public.discord_bridge_threads WHERE discord_thread_id = '4180000000000000001'),
    (pg_temp.v('bridged') #>> '{}')::uuid, 'and pairs with its Discord thread');
SELECT is(
    (SELECT applied_tags FROM public.threads WHERE id = (pg_temp.v('general-thread') #>> '{}')::uuid),
    '{}'::uuid[], 'a thread outside a forum carries no tags');

-- ---------------------------------------------------------------------------
-- The list
-- ---------------------------------------------------------------------------

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(
    (SELECT starter #>> '{bot,display_name}' FROM public.list_forum_posts('f4180000-0000-0000-0000-000000000001')
      WHERE id = (pg_temp.v('post') ->> 'thread_id')::uuid),
    'Tracker', 'the list names the starter''s bot');
SELECT is(
    (SELECT starter #>> '{metadata,webhook,name}' FROM public.list_forum_posts('f4180000-0000-0000-0000-000000000001')
      WHERE id = (pg_temp.v('post') ->> 'thread_id')::uuid),
    'CI', 'and the name the webhook sent');
SELECT tests.clear_authentication();

SELECT * FROM finish();
ROLLBACK;
