-- 20261126300001_thread_mention_join.sql: an @mention in a thread reply joins the mentioned
-- account; a new membership reaches the member's own sessions.
--
--   server S     alice owns it; bob, mallory and eve are members; banned is not
--   thread T     in S's channel, created by alice from her message
--   eve          blocked bob
--   cap1..cap60  accounts of another instance, members of S
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(32);

INSERT INTO public.servers (id, name, owner, is_local_server) VALUES
  ('40000000-0000-0000-0000-000000000001', 'Threads', '11111111-0000-0000-0000-000000000001', true);
INSERT INTO public.channels (id, server_id, name, type) VALUES
  ('40000000-0000-0000-0000-000000000002', '40000000-0000-0000-0000-000000000001', 'general', 0);
INSERT INTO auth.users (id, instance_id, aud, role, email) VALUES
  ('40000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'eve400@test.local')
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.profiles (id, auth_user_id, username, display_name, is_local) VALUES
  ('40000000-0000-0000-0000-0000000000b1', '40000000-0000-0000-0000-0000000000a1', 'eve400', 'Eve', true)
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.profiles (id, username, display_name, is_local, domain)
SELECT ('40000000-0000-0000-0001-' || lpad(n::text, 12, '0'))::uuid, 'cap' || n, 'Cap ' || n, false, 'cap400.test'
  FROM generate_series(1, 60) n;
INSERT INTO public.user_servers (user_id, server_id, status) VALUES
  ('11111111-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', 'accepted'),
  ('22222222-0000-0000-0000-000000000002', '40000000-0000-0000-0000-000000000001', 'accepted'),
  ('33333333-0000-0000-0000-000000000003', '40000000-0000-0000-0000-000000000001', 'accepted'),
  ('40000000-0000-0000-0000-0000000000b1', '40000000-0000-0000-0000-000000000001', 'accepted')
ON CONFLICT DO NOTHING;
INSERT INTO public.user_servers (user_id, server_id, status)
SELECT ('40000000-0000-0000-0001-' || lpad(n::text, 12, '0'))::uuid, '40000000-0000-0000-0000-000000000001', 'accepted'
  FROM generate_series(1, 60) n
ON CONFLICT DO NOTHING;
INSERT INTO public.user_blocks (blocker_id, blocked_user_id) VALUES
  ('40000000-0000-0000-0000-0000000000b1', '22222222-0000-0000-0000-000000000002');
INSERT INTO public.server_roles (id, server_id, name, position, permissions, is_default)
SELECT '40000000-0000-0000-0000-000000000006', '40000000-0000-0000-0000-000000000001', 'everyone', 0, 0, true
 WHERE NOT EXISTS (SELECT 1 FROM public.server_roles WHERE server_id = '40000000-0000-0000-0000-000000000001' AND is_default);
INSERT INTO public.server_roles (id, server_id, name, position, permissions) VALUES
  ('40000000-0000-0000-0000-000000000007', '40000000-0000-0000-0000-000000000001', 'crew', 1, 0);
INSERT INTO public.messages (id, channel_id, user_id, content) VALUES
  ('40000000-0000-0000-0000-000000000005', '40000000-0000-0000-0000-000000000002', '11111111-0000-0000-0000-000000000001',
   '[{"type":"text","text":"starter"}]'::jsonb);
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by) VALUES
  ('40000000-0000-0000-0000-000000000004', '40000000-0000-0000-0000-000000000002', '40000000-0000-0000-0000-000000000005', 'T', '11111111-0000-0000-0000-000000000001');

CREATE FUNCTION pg_temp.joined(p_user uuid) RETURNS int LANGUAGE sql AS $fn$
  SELECT count(*)::int FROM public.thread_members
   WHERE thread_id = '40000000-0000-0000-0000-000000000004' AND user_id = p_user;
$fn$;
CREATE FUNCTION pg_temp.members() RETURNS int LANGUAGE sql AS $fn$
  SELECT count(*)::int FROM public.thread_members WHERE thread_id = '40000000-0000-0000-0000-000000000004';
$fn$;
CREATE FUNCTION pg_temp.member_count() RETURNS int LANGUAGE sql AS $fn$
  SELECT member_count FROM public.threads WHERE id = '40000000-0000-0000-0000-000000000004';
$fn$;
-- Broadcasts of T's row to the whole server (broadcast_thread_change).
CREATE FUNCTION pg_temp.row_broadcasts() RETURNS int LANGUAGE sql AS $fn$
  SELECT count(*)::int FROM realtime.messages m
   WHERE m.topic = 'server-structure:40000000-0000-0000-0000-000000000001' AND m.payload->>'type' = 'thread:update';
$fn$;
-- thread:joined events sent to one account's sessions.
CREATE FUNCTION pg_temp.events(p_user uuid) RETURNS int LANGUAGE sql AS $fn$
  SELECT count(*)::int FROM realtime.messages m
   WHERE m.topic = 'user:' || p_user::text AND m.event = 'user_event' AND m.payload->>'type' = 'thread:joined';
$fn$;
-- A reply in T (a channel message when p_thread is false) with the given content.
CREATE FUNCTION pg_temp.reply(p_user uuid, p_content jsonb, p_thread boolean DEFAULT true, p_system boolean DEFAULT false)
RETURNS void LANGUAGE sql AS $fn$
  INSERT INTO public.messages (channel_id, thread_id, user_id, content, is_system)
  VALUES ('40000000-0000-0000-0000-000000000002',
          CASE WHEN p_thread THEN '40000000-0000-0000-0000-000000000004'::uuid END,
          p_user, p_content, p_system);
$fn$;
CREATE FUNCTION pg_temp.mention(p_user uuid) RETURNS jsonb LANGUAGE sql AS $fn$
  SELECT jsonb_build_array(jsonb_build_object('type', 'mention', 'username', (SELECT username FROM public.profiles WHERE id = p_user)));
$fn$;

-- A mention joins a viewer and tells its sessions ---------------------------------------------
DELETE FROM realtime.messages;
SELECT is(pg_temp.joined('33333333-0000-0000-0000-000000000003'), 0, 'mallory is not in T to start');
SELECT pg_temp.reply('22222222-0000-0000-0000-000000000002', pg_temp.mention('33333333-0000-0000-0000-000000000003'));
SELECT is(pg_temp.joined('33333333-0000-0000-0000-000000000003'), 1, 'a mention joins a viewer');
SELECT is(pg_temp.member_count(), pg_temp.members(), 'and member_count counts the new member');
SELECT is(pg_temp.row_broadcasts(), 1, 'a reply that enrols its author and a mentioned account writes the thread row once');
SELECT is((SELECT message_count FROM public.threads WHERE id = '40000000-0000-0000-0000-000000000004'), 1, 'with the message counted');
SELECT is(
  (SELECT m.payload - 'id' FROM realtime.messages m
    WHERE m.topic = 'user:33333333-0000-0000-0000-000000000003' AND m.event = 'user_event'
      AND m.payload->>'type' = 'thread:joined'),
  '{"type":"thread:joined","thread_id":"40000000-0000-0000-0000-000000000004","channel_id":"40000000-0000-0000-0000-000000000002"}'::jsonb,
  'the membership is sent to the member''s own sessions');
SELECT is(pg_temp.events('22222222-0000-0000-0000-000000000002'), 1, 'and the author''s, who joined by posting');

DELETE FROM realtime.messages WHERE topic LIKE 'server-structure:%';
SELECT pg_temp.reply('22222222-0000-0000-0000-000000000002', pg_temp.mention('33333333-0000-0000-0000-000000000003'));
SELECT is(pg_temp.events('33333333-0000-0000-0000-000000000003'), 1, 'a member mentioned again gets no second event');
SELECT is(pg_temp.row_broadcasts(), 1, 'a reply that adds no one writes the thread row once');

-- Mallory leaves; a mention brings her back.
SELECT tests.authenticate_as('cccccccc-0000-0000-0000-000000000003');
SELECT public.leave_thread('40000000-0000-0000-0000-000000000004');
SELECT tests.clear_authentication();
SELECT is(pg_temp.joined('33333333-0000-0000-0000-000000000003'), 0, 'mallory left');
SELECT pg_temp.reply('22222222-0000-0000-0000-000000000002', pg_temp.mention('33333333-0000-0000-0000-000000000003'));
SELECT is(pg_temp.joined('33333333-0000-0000-0000-000000000003'), 1, 'a mention brings back someone who left');
SELECT is((SELECT count(*)::int FROM public.thread_departures
            WHERE thread_id = '40000000-0000-0000-0000-000000000004' AND user_id = '33333333-0000-0000-0000-000000000003'),
          0, 'and ends the departure');

-- Who is not added -----------------------------------------------------------------------------
SELECT pg_temp.reply('22222222-0000-0000-0000-000000000002', pg_temp.mention('44444444-0000-0000-0000-000000000004'));
SELECT is(pg_temp.joined('44444444-0000-0000-0000-000000000004'), 0, 'a mention of someone who cannot view the channel joins no one');

DELETE FROM public.thread_members WHERE thread_id = '40000000-0000-0000-0000-000000000004' AND user_id = '33333333-0000-0000-0000-000000000003';
SELECT pg_temp.reply('22222222-0000-0000-0000-000000000002', jsonb_build_array(
  jsonb_build_object('type', 'mention', 'username', 'mallory'),
  jsonb_build_object('type', 'mention', 'username', 'eve400')));
SELECT is(pg_temp.joined('33333333-0000-0000-0000-000000000003'), 1, 'mentioned with a blocker, the other account joins');
SELECT is(pg_temp.joined('40000000-0000-0000-0000-0000000000b1'), 0, 'an account that blocked the author does not');

UPDATE public.user_blocks SET expires_at = now() - interval '1 day'
 WHERE blocker_id = '40000000-0000-0000-0000-0000000000b1';
SELECT pg_temp.reply('22222222-0000-0000-0000-000000000002', pg_temp.mention('40000000-0000-0000-0000-0000000000b1'));
SELECT is(pg_temp.joined('40000000-0000-0000-0000-0000000000b1'), 1, 'an expired block no longer keeps the account out');

SELECT pg_temp.reply('11111111-0000-0000-0000-000000000001', jsonb_build_array(
  jsonb_build_object('type', 'role_mention', 'roleId', '40000000-0000-0000-0000-000000000007'),
  jsonb_build_object('type', 'role_mention', 'roleId', (SELECT id FROM public.server_roles WHERE server_id = '40000000-0000-0000-0000-000000000001' AND is_default))));
SELECT is(pg_temp.members(), 4, 'a role or @everyone mention joins no one (alice, bob, mallory and eve only)');

DELETE FROM public.thread_members WHERE thread_id = '40000000-0000-0000-0000-000000000004' AND user_id = '33333333-0000-0000-0000-000000000003';
SELECT set_config('harmony.history_import', 'true', true);
SELECT pg_temp.reply('22222222-0000-0000-0000-000000000002', pg_temp.mention('33333333-0000-0000-0000-000000000003'));
SELECT set_config('harmony.history_import', 'false', true);
SELECT is(pg_temp.joined('33333333-0000-0000-0000-000000000003'), 0, 'a mention under the history-import flag joins no one');

SELECT pg_temp.reply('22222222-0000-0000-0000-000000000002', pg_temp.mention('33333333-0000-0000-0000-000000000003'), false);
SELECT is(pg_temp.joined('33333333-0000-0000-0000-000000000003'), 0, 'a channel message mention joins no thread');
SELECT pg_temp.reply(NULL, pg_temp.mention('33333333-0000-0000-0000-000000000003'), true, true);
SELECT is(pg_temp.joined('33333333-0000-0000-0000-000000000003'), 0, 'a system reply joins no one');
SELECT pg_temp.reply('22222222-0000-0000-0000-000000000002', pg_temp.mention('22222222-0000-0000-0000-000000000002'));
SELECT is(pg_temp.member_count(), pg_temp.members(), 'an author mentioning themselves changes nothing');

-- A bot-authored reply (no user_id) mentioning a viewer joins them.
INSERT INTO public.bots (id, username, display_name, owner_id, is_public) VALUES
  ('40000000-0000-0000-0000-0000000000d1', 'relay400', 'Relay', '11111111-0000-0000-0000-000000000001', true);
INSERT INTO public.messages (channel_id, thread_id, bot_id, content) VALUES
  ('40000000-0000-0000-0000-000000000002', '40000000-0000-0000-0000-000000000004',
   '40000000-0000-0000-0000-0000000000d1', pg_temp.mention('33333333-0000-0000-0000-000000000003'));
SELECT is(pg_temp.joined('33333333-0000-0000-0000-000000000003'), 1, 'a bot-authored reply''s mention joins a viewer');

-- One reply adds at most 50 accounts; accounts of another instance get no event --------------
DELETE FROM realtime.messages;
SELECT pg_temp.reply('11111111-0000-0000-0000-000000000001',
  (SELECT jsonb_agg(jsonb_build_object('type', 'mention', 'userId', p.id, 'username', p.username, 'domain', p.domain))
     FROM public.profiles p WHERE p.domain = 'cap400.test'));
SELECT is((SELECT count(*)::int FROM public.thread_members tm JOIN public.profiles p ON p.id = tm.user_id
            WHERE tm.thread_id = '40000000-0000-0000-0000-000000000004' AND p.domain = 'cap400.test'),
          50, 'a reply naming 60 accounts adds 50');
SELECT is(pg_temp.member_count(), pg_temp.members(), 'and member_count counts them');
SELECT is(pg_temp.row_broadcasts(), 1, 'and writes the thread row once');
SELECT is((SELECT count(*)::int FROM realtime.messages m WHERE m.payload->>'type' = 'thread:joined'),
          0, 'accounts of another instance get no event');

-- A direct join sends the event too.
DELETE FROM public.thread_members WHERE thread_id = '40000000-0000-0000-0000-000000000004' AND user_id = '33333333-0000-0000-0000-000000000003';
INSERT INTO public.thread_members (thread_id, user_id) VALUES
  ('40000000-0000-0000-0000-000000000004', '33333333-0000-0000-0000-000000000003');
SELECT is(pg_temp.events('33333333-0000-0000-0000-000000000003'), 1, 'joining from the thread menu sends the event');
SELECT is(pg_temp.member_count(), pg_temp.members(), 'and is counted at once');
SELECT is(current_setting('harmony.thread_reply', true), '', 'the reply marker is cleared after each reply');

-- Content that is not an array joins no one and does not fail the insert. The table refuses such
-- content and other triggers fail on it, so its checks are dropped and only the thread trigger
-- stays on (rolled back with the rest).
ALTER TABLE public.messages DROP CONSTRAINT messages_content_is_array;
ALTER TABLE public.messages DROP CONSTRAINT messages_content_not_empty;
ALTER TABLE public.messages DISABLE TRIGGER USER;
ALTER TABLE public.messages ENABLE TRIGGER trigger_thread_message_insert;
DELETE FROM public.thread_members WHERE thread_id = '40000000-0000-0000-0000-000000000004' AND user_id = '33333333-0000-0000-0000-000000000003';
SELECT lives_ok($q$SELECT pg_temp.reply('22222222-0000-0000-0000-000000000002', '{"type":"mention","username":"mallory"}'::jsonb)$q$,
    'a reply whose content is not an array is accepted');
SELECT is(pg_temp.joined('33333333-0000-0000-0000-000000000003'), 0, 'and joins no one');
ALTER TABLE public.messages ENABLE TRIGGER USER;

SELECT ok(NOT has_function_privilege('authenticated', 'public.thread_member_joined()', 'EXECUTE')
      AND NOT has_function_privilege('anon', 'public.thread_member_joined()', 'EXECUTE'),
    'no API role runs thread_member_joined');

SELECT * FROM finish();
ROLLBACK;
