-- 20261230100001_pin_notices.sql: a pin posts one authorless notice in its channel or
-- conversation, which counts as unread for nobody and goes to member instances.
--
-- Fixture server_1: alice owns it, bob is a member. Added here:
--   dm462       direct conversation of alice and bob, two messages of bob's
--   forum462    a forum of server_1 with one post
--   thr462      a thread in the fixture channel with one message
-- queue_federation_job is replaced for the transaction with a recorder into tests.fed_jobs:
-- pg_notify delivers only at commit and every file rolls back.

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(20);

CREATE TABLE tests.fed_jobs (name text, data jsonb);
CREATE OR REPLACE FUNCTION public.queue_federation_job(
    p_job_name text, p_job_data jsonb, p_priority integer DEFAULT 5,
    p_retry_limit integer DEFAULT 5, p_expire_in_seconds integer DEFAULT 3600)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp
AS $fn$
BEGIN
  INSERT INTO tests.fed_jobs VALUES (p_job_name, p_job_data);
  RETURN gen_random_uuid();
END;
$fn$;

UPDATE public.servers SET federation_enabled = true WHERE id = '55555555-0000-0000-0000-000000000005';

INSERT INTO public.conversations (id, type, created_by)
VALUES ('f4620000-0000-0000-0000-0000000000c1', 'direct', '11111111-0000-0000-0000-000000000001');
INSERT INTO public.conversation_participants (conversation_id, user_id) VALUES
  ('f4620000-0000-0000-0000-0000000000c1', '11111111-0000-0000-0000-000000000001'),
  ('f4620000-0000-0000-0000-0000000000c1', '22222222-0000-0000-0000-000000000002');
INSERT INTO public.messages (id, conversation_id, user_id, content) VALUES
  ('f4620000-0000-0000-0000-000000000001', 'f4620000-0000-0000-0000-0000000000c1',
   '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"one"}]'),
  ('f4620000-0000-0000-0000-000000000002', 'f4620000-0000-0000-0000-0000000000c1',
   '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"two"}]');

INSERT INTO public.channels (id, server_id, name, type) VALUES
  ('f4620000-0000-0000-0000-0000000000f1', '55555555-0000-0000-0000-000000000005', 'forum462', 15);
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by) VALUES
  ('f4620000-0000-0000-0000-0000000000a1', '66666666-0000-0000-0000-000000000006', '88888888-0000-0000-0000-000000000008',
   'thr462', '11111111-0000-0000-0000-000000000001');
INSERT INTO public.messages (id, channel_id, thread_id, user_id, content) VALUES
  ('f4620000-0000-0000-0000-000000000003', '66666666-0000-0000-0000-000000000006', 'f4620000-0000-0000-0000-0000000000a1',
   '11111111-0000-0000-0000-000000000001', '[{"type":"text","text":"in a thread"}]');
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT public.create_forum_post('f4620000-0000-0000-0000-0000000000f1', 'post462', '{}', '{"content":[{"type":"text","text":"in a post"}]}');
SELECT tests.clear_authentication();
SELECT set_config('t.in_post', (SELECT m.id::text FROM public.messages m
    WHERE m.channel_id = 'f4620000-0000-0000-0000-0000000000f1' AND m.is_system IS NOT TRUE), true);

CREATE FUNCTION pg_temp.notices(p_message uuid) RETURNS SETOF public.messages
LANGUAGE sql AS $$
    SELECT m.* FROM public.messages m
     WHERE m.is_system AND m.metadata ->> 'type' = 'message_pinned' AND m.metadata ->> 'message_id' = p_message::text
$$;
CREATE FUNCTION pg_temp.pin_as(p_user uuid, p_message uuid, p_pin boolean DEFAULT true) RETURNS boolean
LANGUAGE sql AS $$
    SELECT CASE WHEN p_pin THEN public.pin_message(p_message, p_user) ELSE public.unpin_message(p_message, p_user) END
$$;

-- A direct conversation. --------------------------------------------------------------------------
SELECT set_config('t.unread', COALESCE((SELECT jsonb_agg(to_jsonb(h) ORDER BY h.message_seq)::text
    FROM public.message_heads h WHERE h.conversation_id = 'f4620000-0000-0000-0000-0000000000c1'), ''), true);
DELETE FROM tests.fed_jobs;
SELECT ok(pg_temp.pin_as('11111111-0000-0000-0000-000000000001', 'f4620000-0000-0000-0000-000000000001'),
          'a participant pins the other''s message');
SELECT results_eq(
    $q$SELECT n.conversation_id, n.channel_id, n.user_id, n.bot_id, n.metadata, n.content
         FROM pg_temp.notices('f4620000-0000-0000-0000-000000000001') n$q$,
    $q$VALUES ('f4620000-0000-0000-0000-0000000000c1'::uuid, NULL::uuid, NULL::uuid, NULL::uuid,
               '{"type":"message_pinned","actor_id":"11111111-0000-0000-0000-000000000001",
                 "message_id":"f4620000-0000-0000-0000-000000000001"}'::jsonb,
               '[{"type":"text","text":"pinned a message"}]'::jsonb)$q$,
    'one notice in the conversation names who pinned and the message, with no author');
SELECT is(COALESCE((SELECT jsonb_agg(to_jsonb(h) ORDER BY h.message_seq)::text
    FROM public.message_heads h WHERE h.conversation_id = 'f4620000-0000-0000-0000-0000000000c1'), ''),
    current_setting('t.unread'), 'the notice is unread for nobody');
SELECT is((SELECT count(*) FROM tests.fed_jobs), 0::bigint, 'nothing of a conversation''s pin is federated or pushed');
SELECT is((SELECT count(*) FROM public.notifications n
            WHERE n.data ->> 'message_id' IN (SELECT x.id::text FROM pg_temp.notices('f4620000-0000-0000-0000-000000000001') x)),
          0::bigint, 'the notice notifies nobody');

SELECT pg_temp.pin_as('22222222-0000-0000-0000-000000000002', 'f4620000-0000-0000-0000-000000000001');
SELECT is((SELECT count(*) FROM pg_temp.notices('f4620000-0000-0000-0000-000000000001')), 1::bigint,
          'pinning a pinned message posts nothing');
SELECT pg_temp.pin_as('22222222-0000-0000-0000-000000000002', 'f4620000-0000-0000-0000-000000000001', false);
SELECT is((SELECT count(*) FROM pg_temp.notices('f4620000-0000-0000-0000-000000000001')), 1::bigint,
          'an unpin keeps the notice');
SELECT pg_temp.pin_as('22222222-0000-0000-0000-000000000002', 'f4620000-0000-0000-0000-000000000001');
SELECT is((SELECT count(*) FROM pg_temp.notices('f4620000-0000-0000-0000-000000000001')), 1::bigint,
          'pinned again within 10 minutes, it keeps its first notice');
SELECT pg_temp.pin_as('22222222-0000-0000-0000-000000000002', 'f4620000-0000-0000-0000-000000000001', false);
UPDATE public.messages SET created_at = now() - interval '11 minutes'
 WHERE id IN (SELECT id FROM pg_temp.notices('f4620000-0000-0000-0000-000000000001'));
SELECT pg_temp.pin_as('22222222-0000-0000-0000-000000000002', 'f4620000-0000-0000-0000-000000000001');
SELECT is((SELECT count(*) FROM pg_temp.notices('f4620000-0000-0000-0000-000000000001')), 2::bigint,
          'later, it posts another');

INSERT INTO public.user_blocks (blocker_id, blocked_user_id)
VALUES ('11111111-0000-0000-0000-000000000001', '22222222-0000-0000-0000-000000000002');
SELECT pg_temp.pin_as('22222222-0000-0000-0000-000000000002', 'f4620000-0000-0000-0000-000000000002');
SELECT results_eq(
    $q$SELECT (SELECT is_pinned FROM public.messages WHERE id = 'f4620000-0000-0000-0000-000000000002'),
              (SELECT count(*) FROM pg_temp.notices('f4620000-0000-0000-0000-000000000002'))$q$,
    $q$VALUES (true, 0::bigint)$q$, 'a blocked member''s pin posts nothing into the conversation');
DELETE FROM public.user_blocks WHERE blocker_id = '11111111-0000-0000-0000-000000000001';

-- A server channel. -------------------------------------------------------------------------------
DELETE FROM tests.fed_jobs;
SELECT throws_ok(
    $q$SELECT pg_temp.pin_as('22222222-0000-0000-0000-000000000002', '88888888-0000-0000-0000-000000000008')$q$,
    'P0001', 'Permission denied: cannot pin messages', 'a member without the permission pins nothing');
SELECT is((SELECT count(*) FROM pg_temp.notices('88888888-0000-0000-0000-000000000008')), 0::bigint, 'and posts nothing');
SELECT pg_temp.pin_as('11111111-0000-0000-0000-000000000001', '88888888-0000-0000-0000-000000000008');
SELECT results_eq(
    $q$SELECT n.channel_id, n.conversation_id, n.thread_id, n.metadata, n.federation_status
         FROM pg_temp.notices('88888888-0000-0000-0000-000000000008') n$q$,
    $q$VALUES ('66666666-0000-0000-0000-000000000006'::uuid, NULL::uuid, NULL::uuid,
               '{"type":"message_pinned","actor_id":"11111111-0000-0000-0000-000000000001",
                 "message_id":"88888888-0000-0000-0000-000000000008"}'::jsonb, 'queued'::text)$q$,
    'a channel''s pin posts its notice in the channel');
SELECT is((SELECT array_agg(name ORDER BY name) FROM tests.fed_jobs),
          ARRAY['federate-channel-message', 'federate-channel-pin'],
          'the pin and its notice go to member instances');

SELECT pg_temp.pin_as('11111111-0000-0000-0000-000000000001', 'f4620000-0000-0000-0000-000000000003');
SELECT results_eq(
    $q$SELECT n.channel_id, n.thread_id, n.metadata ->> 'thread_id'
         FROM pg_temp.notices('f4620000-0000-0000-0000-000000000003') n$q$,
    $q$VALUES ('66666666-0000-0000-0000-000000000006'::uuid, NULL::uuid, 'f4620000-0000-0000-0000-0000000000a1')$q$,
    'a thread message''s notice is in the channel and names the thread');
SELECT is((SELECT message_count FROM public.threads WHERE id = 'f4620000-0000-0000-0000-0000000000a1'), 1,
          'the thread counts no notice');

SELECT ok(pg_temp.pin_as('11111111-0000-0000-0000-000000000001', current_setting('t.in_post')::uuid),
          'a message of a forum post is pinned');
SELECT is((SELECT count(*) FROM pg_temp.notices(current_setting('t.in_post')::uuid)), 0::bigint,
          'with no notice: a forum shows no messages of its own');

-- An encrypted channel takes the notice, which carries ids only, and federates none of it. ---------
UPDATE public.messages SET is_pinned = false WHERE id = '88888888-0000-0000-0000-000000000008';
DELETE FROM public.messages WHERE id IN (SELECT id FROM pg_temp.notices('88888888-0000-0000-0000-000000000008'));
INSERT INTO public.server_encryption_settings (server_id, encryption_mode)
VALUES ('55555555-0000-0000-0000-000000000005', 'required')
ON CONFLICT (server_id) DO UPDATE SET encryption_mode = 'required';
SELECT set_config('t.encrypted', public.channel_messages_encrypted('66666666-0000-0000-0000-000000000006')::text, true);
DELETE FROM tests.fed_jobs;
SELECT pg_temp.pin_as('11111111-0000-0000-0000-000000000001', '88888888-0000-0000-0000-000000000008');
SELECT is(current_setting('t.encrypted'), 'true', 'the channel is encrypted');
SELECT results_eq(
    $q$SELECT n.federation_status, (SELECT count(*) FROM tests.fed_jobs)
         FROM pg_temp.notices('88888888-0000-0000-0000-000000000008') n$q$,
    $q$VALUES ('skipped'::text, 0::bigint)$q$, 'its notice stays on the instance');

SELECT * FROM finish();
ROLLBACK;
