-- 20261201200003_activity_notice_order.sql: a late notice of an earlier session from a host is
-- stored ended and leaves the current one alone; a group notice lands in the group whose
-- participants are exactly the author and the recipients.
--
--   zed     41200..01 profile of peer.test, in DM 41210..01 with alice and in the groups below
--   groups  g_superset {zed, alice, bob, mallory} (oldest), g_exact {zed, alice, bob},
--           g_mapped {zed, alice} mapped to peer.test's conversation c3, g_other {zed, mallory}
--           mapped to c9, g_left {zed (left), alice} mapped to c5
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(21);

INSERT INTO public.profiles (id, username, display_name, is_local, domain, federated_id) VALUES
  ('41200000-0000-0000-0000-000000000001', 'zed412', 'Zed', false, 'peer.test', 'https://peer.test/users/zed412');
INSERT INTO public.conversations (id, type, created_at, metadata) VALUES
  ('41210000-0000-0000-0000-000000000001', 'direct', now() - interval '9 days', '{}'),
  ('41210000-0000-0000-0000-000000000002', 'group', now() - interval '8 days', '{"federated": true}'),
  ('41210000-0000-0000-0000-000000000003', 'group', now() - interval '7 days', '{"federated": true}'),
  ('41210000-0000-0000-0000-000000000004', 'group', now() - interval '6 days',
   '{"federated": true, "remote_conversation_id": "https://peer.test/c/3"}'),
  ('41210000-0000-0000-0000-000000000005', 'group', now() - interval '5 days',
   '{"federated": true, "remote_conversation_id": "https://peer.test/c/9"}'),
  ('41210000-0000-0000-0000-000000000006', 'group', now() - interval '4 days',
   '{"federated": true, "remote_conversation_id": "https://peer.test/c/5"}');
INSERT INTO public.conversation_participants (conversation_id, user_id, left_at)
SELECT c::uuid, u::uuid, CASE WHEN l THEN now() END
  FROM (VALUES
    ('41210000-0000-0000-0000-000000000001', '41200000-0000-0000-0000-000000000001', false),
    ('41210000-0000-0000-0000-000000000001', '11111111-0000-0000-0000-000000000001', false),
    ('41210000-0000-0000-0000-000000000002', '41200000-0000-0000-0000-000000000001', false),
    ('41210000-0000-0000-0000-000000000002', '11111111-0000-0000-0000-000000000001', false),
    ('41210000-0000-0000-0000-000000000002', '22222222-0000-0000-0000-000000000002', false),
    ('41210000-0000-0000-0000-000000000002', '33333333-0000-0000-0000-000000000003', false),
    ('41210000-0000-0000-0000-000000000003', '41200000-0000-0000-0000-000000000001', false),
    ('41210000-0000-0000-0000-000000000003', '11111111-0000-0000-0000-000000000001', false),
    ('41210000-0000-0000-0000-000000000003', '22222222-0000-0000-0000-000000000002', false),
    ('41210000-0000-0000-0000-000000000004', '41200000-0000-0000-0000-000000000001', false),
    ('41210000-0000-0000-0000-000000000004', '11111111-0000-0000-0000-000000000001', false),
    ('41210000-0000-0000-0000-000000000005', '41200000-0000-0000-0000-000000000001', false),
    ('41210000-0000-0000-0000-000000000005', '33333333-0000-0000-0000-000000000003', false),
    ('41210000-0000-0000-0000-000000000006', '41200000-0000-0000-0000-000000000001', true),
    ('41210000-0000-0000-0000-000000000006', '11111111-0000-0000-0000-000000000001', false)) v(c, u, l);

-- A notice of session 41230..0<n> (system row 41230..a<n>) started p_ago before now.
CREATE FUNCTION pg_temp.notice(p_n integer, p_ago interval, p_status text DEFAULT 'active', p_extra jsonb DEFAULT '{}') RETURNS jsonb
LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'session', '41230000-0000-0000-0000-00000000000' || p_n, 'message', '41230000-0000-0000-0000-0000000000a' || p_n,
    'ap_id', 'https://peer.test/messages/41230000-0000-0000-0000-0000000000a' || p_n,
    'host', 'peer.test', 'context', 'direct', 'conversation_id', '41210000-0000-0000-0000-000000000001',
    'started_by', '41200000-0000-0000-0000-000000000001', 'status', p_status,
    'app', jsonb_build_object('id', 'drawinphone', 'name', 'DrawinPhone', 'builtin', true, 'version', '1.0.0',
                              'min_players', 2, 'max_players', 16),
    'players', jsonb_build_array('41200000-0000-0000-0000-000000000001'), 'player_count', 1,
    'started_at', now() - p_ago, 'relay_url', 'wss://peer.test/api/federation/activities/socket',
    'relay_versions', jsonb_build_array(1)) || p_extra
$$;
CREATE FUNCTION pg_temp.state(p_n integer) RETURNS text LANGUAGE sql AS $$
  SELECT r.status || CASE WHEN r.ended_at IS NOT NULL THEN ' ' || round(extract(epoch FROM now() - r.ended_at) / 60) || 'm ago' ELSE '' END
    FROM public.remote_activity_sessions r WHERE r.id = ('41230000-0000-0000-0000-00000000000' || p_n)::uuid
$$;
CREATE FUNCTION pg_temp.receive(p_notice jsonb) RETURNS text LANGUAGE sql AS $$
  SELECT public.receive_remote_activity_notice(p_notice)
$$;

-- A late notice of an earlier session. ---------------------------------------------------------
SELECT is(pg_temp.receive(pg_temp.notice(2, interval '2 minutes')), 'stored', 'the current session S2 is stored');
SELECT is(pg_temp.receive(pg_temp.notice(1, interval '10 minutes')), 'ended',
  'a late notice of S1, started before S2, is stored ended');
SELECT is(pg_temp.state(2), 'active', 'S2 stays active');
SELECT is(pg_temp.state(1), 'ended 2m ago', 'S1 ended when S2 started');
SELECT is((SELECT metadata ->> 'type' || ' ' || (metadata ->> 'duration_seconds') FROM public.messages
            WHERE id = '41230000-0000-0000-0000-0000000000a1'),
  'activity_ended 480', 'S1''s system row reads as played, for its eight minutes');
SELECT is(pg_temp.receive(pg_temp.notice(2, interval '2 minutes')), 'stored', 'S2''s next notice is stored, not ended');
SELECT is(pg_temp.receive(pg_temp.notice(1, interval '10 minutes')), 'ended', 'S1''s next notice answers ended');
SELECT is(pg_temp.receive(pg_temp.notice(4, interval '20 minutes', 'ended', jsonb_build_object('ended_at', now() - interval '15 minutes'))),
  'ended', 'a late end of an even earlier session is stored');
SELECT is(pg_temp.state(4), 'ended 15m ago', 'at the end the host gave');
SELECT is(pg_temp.receive(pg_temp.notice(3, interval '1 minute')), 'stored', 'a start after S2 is stored');
SELECT is(pg_temp.state(2), 'ended 1m ago', 'and ends S2 when it started');
SELECT is((SELECT count(*)::int FROM public.remote_activity_sessions
            WHERE conversation_id = '41210000-0000-0000-0000-000000000001' AND status = 'active'),
  1, 'one session of the host is active in the DM');

-- Channels follow the same order. -----------------------------------------------------------------
SELECT is(pg_temp.receive(pg_temp.notice(5, interval '1 minute', 'active',
            '{"context": "channel", "conversation_id": null, "channel_id": "66666666-0000-0000-0000-000000000006"}')),
  'stored', 'a channel session is stored');
SELECT is(pg_temp.receive(pg_temp.notice(6, interval '30 minutes', 'active',
            '{"context": "channel", "conversation_id": null, "channel_id": "66666666-0000-0000-0000-000000000006"}')),
  'ended', 'a late notice of an earlier one in the channel is stored ended');
SELECT is(pg_temp.state(5), 'active', 'the channel''s current session stays active');

-- The group a notice belongs to. ----------------------------------------------------------------
SELECT is(public.activity_notice_conversation('41200000-0000-0000-0000-000000000001',
            ARRAY['11111111-0000-0000-0000-000000000001', '22222222-0000-0000-0000-000000000002']::uuid[], NULL, true),
  '41210000-0000-0000-0000-000000000003'::uuid,
  'a notice to alice and bob lands in the group of exactly zed, alice and bob, not the older larger one');
SELECT is(public.activity_notice_conversation('41200000-0000-0000-0000-000000000001',
            ARRAY['22222222-0000-0000-0000-000000000002']::uuid[], NULL, true),
  NULL, 'a notice to bob alone finds no group: every group with bob has others');
SELECT is(public.activity_notice_conversation('41200000-0000-0000-0000-000000000001',
            ARRAY['33333333-0000-0000-0000-000000000003']::uuid[], 'https://peer.test/c/3', true),
  '41210000-0000-0000-0000-000000000004'::uuid, 'the host''s conversation id finds its copy');
SELECT is(public.activity_notice_conversation('41200000-0000-0000-0000-000000000001',
            ARRAY['33333333-0000-0000-0000-000000000003']::uuid[], 'https://peer.test/c/7', true),
  NULL, 'a group mapped to another conversation id is not this one');
SELECT is(public.activity_notice_conversation('41200000-0000-0000-0000-000000000001',
            ARRAY['33333333-0000-0000-0000-000000000003']::uuid[], NULL, true),
  '41210000-0000-0000-0000-000000000005'::uuid, 'without an id, the exact participants find it');
SELECT is(public.activity_notice_conversation('41200000-0000-0000-0000-000000000001',
            ARRAY['11111111-0000-0000-0000-000000000001']::uuid[], 'https://peer.test/c/5', true),
  NULL, 'a group the author left takes no notice from them');

SELECT * FROM finish();
ROLLBACK;
