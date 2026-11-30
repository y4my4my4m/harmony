-- 20261130100001_federated_activities.sql: activity players from other instances, sessions other
-- instances host, and the notice outbox.
--
--   zed        40700..01 profile of peer.test, accepted member of server_1, in DM 40710..01 with alice
--   quinn      40700..02 profile of blocked.test (instance blocked here), member of server_1
--   suspended  40700..03 profile of peer.test, suspended, member of server_1
--   copy       40720..01 a copy of peer.test's server with text channel 40720..02; alice a member
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(44);

INSERT INTO public.profiles (id, username, display_name, is_local, domain, federated_id, is_suspended) VALUES
  ('40700000-0000-0000-0000-000000000001', 'zed', 'Zed', false, 'peer.test', 'https://peer.test/users/zed', false),
  ('40700000-0000-0000-0000-000000000002', 'quinn', 'Quinn', false, 'blocked.test', 'https://blocked.test/users/quinn', false),
  ('40700000-0000-0000-0000-000000000003', 'sus', 'Sus', false, 'peer.test', 'https://peer.test/users/sus', true);
INSERT INTO public.federated_instances (domain, is_blocked) VALUES ('blocked.test', true)
ON CONFLICT (domain) DO UPDATE SET is_blocked = true;
UPDATE public.servers SET federation_enabled = true WHERE id = '55555555-0000-0000-0000-000000000005';
INSERT INTO public.user_servers (user_id, server_id, status) VALUES
  ('40700000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'accepted'),
  ('40700000-0000-0000-0000-000000000002', '55555555-0000-0000-0000-000000000005', 'accepted'),
  ('40700000-0000-0000-0000-000000000003', '55555555-0000-0000-0000-000000000005', 'accepted');
INSERT INTO public.conversations (id, type) VALUES ('40710000-0000-0000-0000-000000000001', 'direct');
INSERT INTO public.conversation_participants (conversation_id, user_id) VALUES
  ('40710000-0000-0000-0000-000000000001', '11111111-0000-0000-0000-000000000001'),
  ('40710000-0000-0000-0000-000000000001', '40700000-0000-0000-0000-000000000001');
INSERT INTO public.servers (id, name, owner, is_local_server, federation_enabled) VALUES
  ('40720000-0000-0000-0000-000000000001', 'Peer server', '40700000-0000-0000-0000-000000000001', false, true);
INSERT INTO public.channels (id, server_id, name, type) VALUES
  ('40720000-0000-0000-0000-000000000002', '40720000-0000-0000-0000-000000000001', 'games', 0);
INSERT INTO public.user_servers (user_id, server_id, status) VALUES
  ('11111111-0000-0000-0000-000000000001', '40720000-0000-0000-0000-000000000001', 'accepted');

CREATE FUNCTION pg_temp.notice(p_session uuid, p_message uuid, p_status text, p_extra jsonb DEFAULT '{}') RETURNS jsonb
LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'session', p_session, 'message', p_message, 'ap_id', 'https://peer.test/messages/' || p_message,
    'host', 'peer.test', 'context', 'direct', 'conversation_id', '40710000-0000-0000-0000-000000000001',
    'started_by', '40700000-0000-0000-0000-000000000001', 'status', p_status,
    'app', jsonb_build_object('id', 'drawinphone', 'name', 'DrawinPhone', 'builtin', true, 'version', '1.0.0',
                              'min_players', 2, 'max_players', 16),
    'players', jsonb_build_array('40700000-0000-0000-0000-000000000001'), 'player_count', 1,
    'started_at', now() - interval '1 minute', 'relay_url', 'wss://peer.test/api/federation/activities/socket',
    'relay_versions', jsonb_build_array(1)) || p_extra
$$;

-- Admission. ----------------------------------------------------------------------------------
SELECT is(public.activity_join_refusal('40700000-0000-0000-0000-000000000001', NULL, '66666666-0000-0000-0000-000000000006', false), NULL,
  'a member of another instance joins a channel''s activity here');
SELECT is(public.activity_join_refusal('40700000-0000-0000-0000-000000000001', '40710000-0000-0000-0000-000000000001', NULL, false), NULL,
  'and one in a DM it is in');
SELECT is(public.activity_join_refusal('40700000-0000-0000-0000-000000000002', NULL, '66666666-0000-0000-0000-000000000006', false), 'NOT_FOUND',
  'a profile of a blocked instance is refused as unknown');
SELECT is(public.activity_join_refusal('40700000-0000-0000-0000-000000000003', NULL, '66666666-0000-0000-0000-000000000006', false), 'NOT_FOUND',
  'a suspended profile is refused as unknown');
UPDATE public.servers SET federation_enabled = false WHERE id = '55555555-0000-0000-0000-000000000005';
SELECT is(public.activity_join_refusal('40700000-0000-0000-0000-000000000001', NULL, '66666666-0000-0000-0000-000000000006', false), 'NOT_FOUND',
  'with the server''s federation off a remote member is refused');
SELECT is(public.activity_join_refusal('22222222-0000-0000-0000-000000000002', NULL, '66666666-0000-0000-0000-000000000006', false), NULL,
  'a local member is not');
-- Turning federation off removes remote members; they come back for what follows.
UPDATE public.servers SET federation_enabled = true WHERE id = '55555555-0000-0000-0000-000000000005';
INSERT INTO public.user_servers (user_id, server_id, status) VALUES
  ('40700000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'accepted'),
  ('40700000-0000-0000-0000-000000000002', '55555555-0000-0000-0000-000000000005', 'accepted'),
  ('40700000-0000-0000-0000-000000000003', '55555555-0000-0000-0000-000000000005', 'accepted')
ON CONFLICT (user_id, server_id) DO UPDATE SET status = 'accepted';
SELECT is(public.activity_join_refusal('11111111-0000-0000-0000-000000000001', NULL, '40720000-0000-0000-0000-000000000002', true), 'SERVER_NOT_LOCAL',
  'a copy''s channel still never hosts');

-- Starts, outbox and the notice. --------------------------------------------------------------
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
CREATE TEMP TABLE dm ON COMMIT DROP AS
  SELECT public.start_activity_session('drawinphone', '40710000-0000-0000-0000-000000000001', NULL) AS r;
CREATE TEMP TABLE local_dm ON COMMIT DROP AS
  SELECT public.start_activity_session('drawinphone', '77777777-0000-0000-0000-000000000007', NULL) AS r;
SELECT tests.clear_authentication();
GRANT SELECT ON dm, local_dm TO service_role;

SELECT is((SELECT m.metadata ->> 'session_id' FROM public.messages m
            WHERE m.id = (SELECT (r -> 'session' ->> 'message_id')::uuid FROM dm)),
          (SELECT r -> 'session' ->> 'id' FROM dm),
  'the system row carries session_id from its insert');
SELECT ok(EXISTS (SELECT 1 FROM public.activity_session_outbox o WHERE o.session_id = (SELECT (r -> 'session' ->> 'id')::uuid FROM dm)),
  'a DM with a participant elsewhere queues its notice');
SELECT ok(NOT EXISTS (SELECT 1 FROM public.activity_session_outbox o WHERE o.session_id = (SELECT (r -> 'session' ->> 'id')::uuid FROM local_dm)),
  'a DM of local accounts does not');

CREATE TEMP TABLE claimed ON COMMIT DROP AS SELECT * FROM public.activity_outbox_claim(10);
SELECT is((SELECT count(*)::int FROM claimed WHERE session_id = (SELECT (r -> 'session' ->> 'id')::uuid FROM dm) AND NOT announced), 1,
  'the claim hands the due notice out, not yet announced');
SELECT is((SELECT count(*)::int FROM public.activity_outbox_claim(10)), 0, 'and leases it: a second claim takes nothing');
SELECT public.activity_outbox_sent((SELECT (r -> 'session' ->> 'id')::uuid FROM dm), false);
SELECT ok((SELECT announced AND due_at > now() + interval '4 minutes' FROM public.activity_session_outbox
            WHERE session_id = (SELECT (r -> 'session' ->> 'id')::uuid FROM dm)),
  'once sent it is announced and due again in 5 minutes');
SELECT ok(public.activity_session_sync((SELECT (r -> 'session' ->> 'id')::uuid FROM dm),
            ARRAY['11111111-0000-0000-0000-000000000001', '40700000-0000-0000-0000-000000000001']::uuid[],
            '11111111-0000-0000-0000-000000000001'), 'the relay syncs a new player');
SELECT ok((SELECT dirty AND due_at <= sent_at + interval '20 seconds' FROM public.activity_session_outbox
            WHERE session_id = (SELECT (r -> 'session' ->> 'id')::uuid FROM dm)),
  'a player change makes the notice due 20 seconds after the last send');
SELECT is((public.activity_session_notice((SELECT (r -> 'session' ->> 'id')::uuid FROM dm)) -> 'players' -> 1 ->> 'federated_id'),
  'https://peer.test/users/zed', 'the notice names a remote player by its actor id');
SELECT is((SELECT jsonb_array_length(public.activity_session_notice((SELECT (r -> 'session' ->> 'id')::uuid FROM dm)) -> 'conversation' -> 'participants')), 2,
  'and lists the conversation''s participants for delivery');
SELECT ok(public.activity_session_finish((SELECT (r -> 'session' ->> 'id')::uuid FROM dm), 'host_ended'), 'the session ends');
SELECT ok((SELECT due_at <= now() FROM public.activity_session_outbox WHERE session_id = (SELECT (r -> 'session' ->> 'id')::uuid FROM dm)),
  'and its notice is due at once');
SELECT public.activity_outbox_sent((SELECT (r -> 'session' ->> 'id')::uuid FROM dm), true);
SELECT ok(NOT EXISTS (SELECT 1 FROM public.activity_session_outbox WHERE session_id = (SELECT (r -> 'session' ->> 'id')::uuid FROM dm)),
  'the ended notice sent, its row goes');

-- A start by a member of another instance. ----------------------------------------------------
SELECT is((public.start_activity_session_as('40700000-0000-0000-0000-000000000001', 'drawinphone', '66666666-0000-0000-0000-000000000006')
            -> 'session' ->> 'started_by'), '40700000-0000-0000-0000-000000000001',
  'a remote member starts in a channel here');
SELECT throws_ok($q$SELECT public.start_activity_session_as('11111111-0000-0000-0000-000000000001', 'drawinphone', '66666666-0000-0000-0000-000000000006')$q$,
  '42501', 'NOT_FOUND', 'the remote start refuses a local profile');
SELECT throws_ok($q$SELECT public.start_activity_session_as('40700000-0000-0000-0000-000000000002', 'drawinphone', '66666666-0000-0000-0000-000000000006')$q$,
  '42501', 'NOT_FOUND', 'and a profile of a blocked instance');
SELECT ok(EXISTS (SELECT 1 FROM public.activity_session_outbox o JOIN public.activity_sessions s ON s.id = o.session_id
                   WHERE s.channel_id = '66666666-0000-0000-0000-000000000006' AND s.status = 'active'),
  'a channel with members elsewhere queues its notice');
UPDATE public.activity_sessions SET status = 'ended', ended_at = now() WHERE channel_id = '66666666-0000-0000-0000-000000000006';
INSERT INTO public.activity_sessions (app_id, context, channel_id, server_id, started_by, host_id, status, ended_at, started_at)
SELECT 'drawinphone', 'channel', '66666666-0000-0000-0000-000000000006', '55555555-0000-0000-0000-000000000005',
       p.id, p.id, 'ended', now(), now() - interval '1 minute'
  FROM generate_series(1, 30), public.profiles p WHERE p.id = '40700000-0000-0000-0000-000000000003';
SELECT throws_ok($q$SELECT public.start_activity_session_as('40700000-0000-0000-0000-000000000001', 'drawinphone', '66666666-0000-0000-0000-000000000006')$q$,
  '54000', 'ACTIVITY_RATE_LIMITED', 'past 30 starts in 10 minutes by one instance, its members wait');

-- Sessions hosted elsewhere. ------------------------------------------------------------------
SELECT is(public.receive_remote_activity_notice(pg_temp.notice('40730000-0000-0000-0000-000000000001', '40730000-0000-0000-0000-0000000000a1', 'active')),
  'stored', 'a host''s notice for a DM is stored');
SELECT is((SELECT metadata ->> 'type' || '/' || (metadata ->> 'session_id') FROM public.messages WHERE id = '40730000-0000-0000-0000-0000000000a1'),
  'activity_started/40730000-0000-0000-0000-000000000001', 'with its system row in the conversation');
SELECT is((SELECT m.conversation_id FROM public.messages m WHERE m.id = '40730000-0000-0000-0000-0000000000a1'),
  '40710000-0000-0000-0000-000000000001'::uuid, 'in the conversation it names');

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT is(public.get_activity_sessions('40710000-0000-0000-0000-000000000001', NULL) -> 0 ->> 'host', 'peer.test',
  'the participant here lists it, hosted on peer.test');
SELECT is(public.get_activity_session('40730000-0000-0000-0000-000000000001') -> 'remote' -> 'relay_versions', '[1]'::jsonb,
  'and reads it by id with the relay versions the host speaks');
SELECT is(public.start_activity_session('drawinphone', '40710000-0000-0000-0000-000000000001', NULL) ->> 'existing', 'true',
  'a start in that DM joins the session the other instance hosts');
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(public.get_activity_session('40730000-0000-0000-0000-000000000001'), NULL, 'a non-participant cannot read it');
SELECT tests.clear_authentication();

SELECT is(public.receive_remote_activity_notice(pg_temp.notice('40730000-0000-0000-0000-000000000001', '40730000-0000-0000-0000-0000000000a1', 'active',
            jsonb_build_object('host', 'other.test'))), 'conflict', 'another host cannot speak for that session');
SELECT is(public.receive_remote_activity_notice(pg_temp.notice('40730000-0000-0000-0000-000000000002', '40730000-0000-0000-0000-0000000000a2', 'active')),
  'stored', 'a newer start from the same host');
SELECT is((SELECT status FROM public.remote_activity_sessions WHERE id = '40730000-0000-0000-0000-000000000001'), 'ended',
  'ends the session it held here');
SELECT is((SELECT metadata ->> 'type' FROM public.messages WHERE id = '40730000-0000-0000-0000-0000000000a1'), 'activity_ended',
  'and turns its notice into played');
SELECT is(public.receive_remote_activity_notice(pg_temp.notice('40730000-0000-0000-0000-000000000002', '40730000-0000-0000-0000-0000000000a2', 'ended',
            jsonb_build_object('ended_at', now(), 'played', jsonb_build_array('40700000-0000-0000-0000-000000000001', '11111111-0000-0000-0000-000000000001'),
                               'played_count', 2))),
  'ended', 'the host''s end');
SELECT is((SELECT (metadata ->> 'player_count')::int FROM public.messages WHERE id = '40730000-0000-0000-0000-0000000000a2'), 2,
  'rewrites the notice with who played');

UPDATE public.remote_activity_sessions SET status = 'active', ended_at = NULL, last_heard_at = now() - interval '13 minutes'
 WHERE id = '40730000-0000-0000-0000-000000000002';
UPDATE public.messages SET metadata = metadata || '{"type": "activity_started"}' WHERE id = '40730000-0000-0000-0000-0000000000a2';
SELECT ok(public.reap_activity_sessions() >= 1, 'the reaper ends a remote session unheard of for 12 minutes');
SELECT is((SELECT status FROM public.remote_activity_sessions WHERE id = '40730000-0000-0000-0000-000000000002'), 'ended', 'that one');

-- Notice conversations. ----------------------------------------------------------------------
SELECT is(public.activity_notice_conversation('40700000-0000-0000-0000-000000000001',
            ARRAY['11111111-0000-0000-0000-000000000001']::uuid[], NULL, false),
  '40710000-0000-0000-0000-000000000001'::uuid, 'a direct notice finds the DM it belongs to');
SELECT is(public.activity_notice_conversation('40700000-0000-0000-0000-000000000001',
            ARRAY['22222222-0000-0000-0000-000000000002']::uuid[], NULL, false),
  NULL, 'and never opens one');

-- Grants. -------------------------------------------------------------------------------------
SELECT ok(NOT has_table_privilege('authenticated', 'public.remote_activity_sessions', 'SELECT')
          AND NOT has_table_privilege('authenticated', 'public.activity_session_outbox', 'SELECT'),
  'accounts read neither table');
SELECT ok(NOT has_function_privilege('authenticated', 'public.start_activity_session_as(uuid, text, uuid)', 'EXECUTE')
          AND NOT has_function_privilege('authenticated', 'public.receive_remote_activity_notice(jsonb)', 'EXECUTE')
          AND NOT has_function_privilege('authenticated', 'public.activity_session_start(uuid, text, uuid, uuid, boolean)', 'EXECUTE'),
  'nor call the service functions');

SELECT * FROM finish();
ROLLBACK;
