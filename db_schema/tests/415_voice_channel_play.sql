-- 20261201300001_voice_channel_play.sql: a voice channel's game is the channel's, its call's and its
-- chat's; joining or starting it takes what a text channel's does, or a place in its call; its start
-- and end are announced on the channel's voice topic.
--
--   #den      41500..01 server_1 voice channel; nobody in its call
--   #booth    41500..02 server_1 voice channel where @everyone lacks SEND_MESSAGES (override deny)
--   #back     41500..03 server_1 voice channel bob may not view (user override): restricted
--   zed       41510..01 profile of peer.test, accepted member of server_1
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(32);

INSERT INTO public.channels (id, server_id, name, type) VALUES
  ('41500000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'den', 1),
  ('41500000-0000-0000-0000-000000000002', '55555555-0000-0000-0000-000000000005', 'booth', 1),
  ('41500000-0000-0000-0000-000000000003', '55555555-0000-0000-0000-000000000005', 'back', 1);
INSERT INTO public.channel_permission_overrides (channel_id, target_type, role_id, allow_permissions, deny_permissions)
SELECT '41500000-0000-0000-0000-000000000002', 'role', sr.id, 0, 4096
  FROM public.server_roles sr WHERE sr.server_id = '55555555-0000-0000-0000-000000000005' AND sr.is_default;
INSERT INTO public.channel_permission_overrides (channel_id, target_type, user_id, allow_permissions, deny_permissions) VALUES
  ('41500000-0000-0000-0000-000000000003', 'user', '22222222-0000-0000-0000-000000000002', 0, 2);
INSERT INTO public.profiles (id, username, display_name, is_local, domain, federated_id) VALUES
  ('41510000-0000-0000-0000-000000000001', 'zed415', 'Zed', false, 'peer.test', 'https://peer.test/users/zed415');
UPDATE public.servers SET federation_enabled = true WHERE id = '55555555-0000-0000-0000-000000000005';
INSERT INTO public.user_servers (user_id, server_id, status) VALUES
  ('41510000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'accepted')
ON CONFLICT (user_id, server_id) DO UPDATE SET status = 'accepted';

-- Game broadcasts of a channel on a topic, by the session status they carry.
CREATE FUNCTION tests.games415(p_topic text, p_channel uuid, p_status text) RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $fn$
  SELECT count(*)::int FROM realtime.messages
   WHERE event = 'voice-channel-event'
     AND topic = p_topic
     AND payload ->> 'event' = 'game'
     AND payload ->> 'channelId' = p_channel::text
     AND payload -> 'session' ->> 'status' = p_status
$fn$;

-- Who may play. ----------------------------------------------------------------------------------
SELECT is(public.activity_join_refusal('22222222-0000-0000-0000-000000000002', NULL, '41500000-0000-0000-0000-000000000001', false), NULL,
  'bob joins a voice channel''s game without being in its call');
SELECT is(public.activity_join_refusal('22222222-0000-0000-0000-000000000002', NULL, '41500000-0000-0000-0000-000000000001', true), NULL,
  'and starts one');
SELECT is(public.activity_join_refusal('22222222-0000-0000-0000-000000000002', NULL, '41500000-0000-0000-0000-000000000002', false), 'CANNOT_SEND',
  'a voice channel he cannot send in refuses him, as a text channel does');
SELECT is(public.activity_join_refusal('22222222-0000-0000-0000-000000000002', NULL, '41500000-0000-0000-0000-000000000002', true), 'CANNOT_SEND',
  'a start there too');
SELECT is(public.activity_join_refusal('33333333-0000-0000-0000-000000000003', NULL, '41500000-0000-0000-0000-000000000001', false), 'NOT_FOUND',
  'mallory, outside the server, is refused');
SELECT is(public.activity_join_refusal('22222222-0000-0000-0000-000000000002', NULL, '41500000-0000-0000-0000-000000000003', false), 'NOT_FOUND',
  'bob cannot play in a voice channel he cannot view');
INSERT INTO public.server_member_timeouts (server_id, user_id, until, reason) VALUES
  ('55555555-0000-0000-0000-000000000005', '22222222-0000-0000-0000-000000000002', now() + interval '1 hour', 'test');
SELECT is(public.activity_join_refusal('22222222-0000-0000-0000-000000000002', NULL, '41500000-0000-0000-0000-000000000001', false), 'MEMBER_TIMED_OUT',
  'a timed-out member is refused');
DELETE FROM public.server_member_timeouts
 WHERE server_id = '55555555-0000-0000-0000-000000000005' AND user_id = '22222222-0000-0000-0000-000000000002';
SELECT is(public.activity_join_refusal('41510000-0000-0000-0000-000000000001', NULL, '41500000-0000-0000-0000-000000000001', false), NULL,
  'a member of another instance plays a voice channel''s game here');
SELECT is(public.activity_join_refusal('41510000-0000-0000-0000-000000000001', NULL, '41500000-0000-0000-0000-000000000002', false), 'CANNOT_SEND',
  'under the same Send Messages rule');
SELECT is(position('NOT_IN_CALL' IN pg_get_functiondef('public.activity_join_refusal(uuid, uuid, uuid, boolean)'::regprocedure)), 0,
  'NOT_IN_CALL is no refusal any more');

-- The call admits without Send Messages. ---------------------------------------------------------
INSERT INTO public.voice_channel_participants (channel_id, user_id, server_id) VALUES
  ('41500000-0000-0000-0000-000000000002', '22222222-0000-0000-0000-000000000002', '55555555-0000-0000-0000-000000000005'),
  ('41500000-0000-0000-0000-000000000002', '41510000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005');
INSERT INTO public.activity_sessions (id, app_id, context, channel_id, server_id, started_by, host_id, members) VALUES
  ('41520000-0000-0000-0000-000000000001', 'drawinphone', 'voice', '41500000-0000-0000-0000-000000000002',
   '55555555-0000-0000-0000-000000000005', '11111111-0000-0000-0000-000000000001', '11111111-0000-0000-0000-000000000001',
   ARRAY['11111111-0000-0000-0000-000000000001']::uuid[]);
SELECT is(public.activity_join_refusal('22222222-0000-0000-0000-000000000002', NULL, '41500000-0000-0000-0000-000000000002', false), NULL,
  'in the booth''s call, bob joins its game without Send Messages');
SELECT is(public.activity_join_refusal('22222222-0000-0000-0000-000000000002', NULL, '41500000-0000-0000-0000-000000000002', true), NULL,
  'and starts one');
SELECT is(public.activity_join_refusal('41510000-0000-0000-0000-000000000001', NULL, '41500000-0000-0000-0000-000000000002', false), NULL,
  'a member of another instance in the call too');
SELECT is(public.activity_session_admit('41520000-0000-0000-0000-000000000001', '22222222-0000-0000-0000-000000000002') ->> 'refusal', NULL,
  'the relay admits bob from the call');
DELETE FROM public.voice_channel_participants
 WHERE channel_id = '41500000-0000-0000-0000-000000000002' AND user_id = '22222222-0000-0000-0000-000000000002';
SELECT is(public.activity_session_admit('41520000-0000-0000-0000-000000000001', '22222222-0000-0000-0000-000000000002') ->> 'refusal', 'CANNOT_SEND',
  'out of the call, the readmit refuses him: he cannot send there');
INSERT INTO public.server_member_timeouts (server_id, user_id, until, reason) VALUES
  ('55555555-0000-0000-0000-000000000005', '22222222-0000-0000-0000-000000000002', now() + interval '1 hour', 'test');
INSERT INTO public.voice_channel_participants (channel_id, user_id, server_id) VALUES
  ('41500000-0000-0000-0000-000000000001', '22222222-0000-0000-0000-000000000002', '55555555-0000-0000-0000-000000000005');
SELECT is(public.activity_join_refusal('22222222-0000-0000-0000-000000000002', NULL, '41500000-0000-0000-0000-000000000001', false), 'MEMBER_TIMED_OUT',
  'a timed-out member in the call is refused');
DELETE FROM public.voice_channel_participants WHERE user_id IN ('22222222-0000-0000-0000-000000000002', '41510000-0000-0000-0000-000000000001');
DELETE FROM public.server_member_timeouts
 WHERE server_id = '55555555-0000-0000-0000-000000000005' AND user_id = '22222222-0000-0000-0000-000000000002';

-- One game for the call and the chat. ------------------------------------------------------------
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
CREATE TEMP TABLE den ON COMMIT DROP AS
  SELECT public.start_activity_session('drawinphone', NULL, '41500000-0000-0000-0000-000000000001') AS r;
SELECT is((SELECT r -> 'session' ->> 'context' || '/' || (r ->> 'existing') FROM den), 'voice/false',
  'bob starts the voice channel''s game from its chat');
SELECT is(public.get_activity_sessions(NULL, '41500000-0000-0000-0000-000000000001') -> 0 ->> 'refusal', NULL,
  'and lists it with nothing refusing him');
SELECT tests.clear_authentication();
SELECT is((SELECT m.channel_id::text || '/' || (m.metadata ->> 'type') FROM public.messages m
            WHERE m.id = (SELECT (r -> 'session' ->> 'message_id')::uuid FROM den)),
  '41500000-0000-0000-0000-000000000001/activity_started', 'its notice is in the voice channel''s chat');

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT is((public.start_activity_session('drawinphone', NULL, '41500000-0000-0000-0000-000000000001') -> 'session' ->> 'id'),
          (SELECT r -> 'session' ->> 'id' FROM den),
  'alice starting there gets that session');
SELECT tests.clear_authentication();

SELECT is(public.activity_session_admit((SELECT (r -> 'session' ->> 'id')::uuid FROM den), '22222222-0000-0000-0000-000000000002') ->> 'refusal', NULL,
  'the relay admits bob outside the call');
INSERT INTO public.voice_channel_participants (channel_id, user_id, server_id) VALUES
  ('41500000-0000-0000-0000-000000000001', '11111111-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005');
DELETE FROM public.voice_channel_participants
 WHERE channel_id = '41500000-0000-0000-0000-000000000001' AND user_id = '11111111-0000-0000-0000-000000000001';
SELECT is(public.activity_session_admit((SELECT (r -> 'session' ->> 'id')::uuid FROM den), '11111111-0000-0000-0000-000000000001') ->> 'refusal', NULL,
  'and readmits alice after she left the call');
SELECT is(public.activity_session_admit((SELECT (r -> 'session' ->> 'id')::uuid FROM den), '41510000-0000-0000-0000-000000000001') -> 'member' ->> 'username',
  'zed415', 'and a member of another instance');

-- Announced on the channel's voice topic. -------------------------------------------------------
SELECT is(tests.games415('voice-channels:55555555-0000-0000-0000-000000000005', '41500000-0000-0000-0000-000000000001', 'active'), 1,
  'the start is announced once on the server''s voice topic');
SELECT is((SELECT payload -> 'session' ->> 'id' FROM realtime.messages
            WHERE event = 'voice-channel-event' AND payload ->> 'event' = 'game'
              AND payload ->> 'channelId' = '41500000-0000-0000-0000-000000000001'),
          (SELECT r -> 'session' ->> 'id' FROM den),
  'with the session');
SELECT ok(public.activity_session_sync((SELECT (r -> 'session' ->> 'id')::uuid FROM den),
            ARRAY['22222222-0000-0000-0000-000000000002', '11111111-0000-0000-0000-000000000001']::uuid[],
            '22222222-0000-0000-0000-000000000002'), 'the relay syncs its players');
SELECT is((SELECT count(*)::int FROM realtime.messages
            WHERE payload ->> 'event' = 'game' AND payload ->> 'channelId' = '41500000-0000-0000-0000-000000000001'), 1,
  'a change of players announces nothing');
SELECT ok(public.activity_session_finish((SELECT (r -> 'session' ->> 'id')::uuid FROM den), 'host_ended'), 'the game ends');
SELECT is(tests.games415('voice-channels:55555555-0000-0000-0000-000000000005', '41500000-0000-0000-0000-000000000001', 'ended'), 1,
  'and its end is announced');

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
CREATE TEMP TABLE back ON COMMIT DROP AS
  SELECT public.start_activity_session('drawinphone', NULL, '41500000-0000-0000-0000-000000000003') AS r;
CREATE TEMP TABLE text_game ON COMMIT DROP AS
  SELECT public.start_activity_session('drawinphone', NULL, '66666666-0000-0000-0000-000000000006') AS r;
SELECT tests.clear_authentication();
SELECT is(tests.games415('voice-channel:41500000-0000-0000-0000-000000000003', '41500000-0000-0000-0000-000000000003', 'active'), 1,
  'a restricted voice channel''s game is announced on its own topic');
SELECT is(tests.games415('voice-channels:55555555-0000-0000-0000-000000000005', '41500000-0000-0000-0000-000000000003', 'active'), 0,
  'not to the whole server');
SELECT is((SELECT count(*)::int FROM realtime.messages
            WHERE payload ->> 'event' = 'game' AND payload ->> 'channelId' = '66666666-0000-0000-0000-000000000006'), 0,
  'a text channel''s game is not announced on a voice topic');

SELECT * FROM finish();
ROLLBACK;
