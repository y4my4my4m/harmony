-- 20261201100001_dm_call_membership.sql: DM call membership recorded by the database.
--
--   alice, bob  fixture DM 77...07
--   mallory     in no conversation of the fixtures; in group 40900000-...-01, alice and bob too, and
--               left group 40900000-...-02
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(55);

DELETE FROM realtime.messages WHERE topic LIKE 'dm-call:%';

INSERT INTO public.conversations (id, type) VALUES
  ('40900000-0000-0000-0000-000000000001', 'group'),
  ('40900000-0000-0000-0000-000000000002', 'group');
INSERT INTO public.conversation_participants (conversation_id, user_id, left_at) VALUES
  ('40900000-0000-0000-0000-000000000001', '11111111-0000-0000-0000-000000000001', NULL),
  ('40900000-0000-0000-0000-000000000001', '22222222-0000-0000-0000-000000000002', NULL),
  ('40900000-0000-0000-0000-000000000001', '33333333-0000-0000-0000-000000000003', NULL),
  ('40900000-0000-0000-0000-000000000002', '11111111-0000-0000-0000-000000000001', NULL),
  ('40900000-0000-0000-0000-000000000002', '33333333-0000-0000-0000-000000000003', now() - interval '1 hour');

CREATE TEMP TABLE out409 (k text PRIMARY KEY, v text);
GRANT ALL ON out409 TO authenticated;

CREATE FUNCTION pg_temp.membership(p_topic text) RETURNS TABLE (type text, profile text, reason text)
LANGUAGE sql AS $$
    SELECT payload ->> 'type', payload ->> 'profileId', payload ->> 'reason'
      FROM realtime.messages
     WHERE topic = p_topic AND event = 'call-membership'
     ORDER BY inserted_at, payload ->> 'type'
$$;

-- Shape and grants --------------------------------------------------------------------------
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.dm_call_participants'::regclass),
          'row-level security is on');
SELECT ok(has_table_privilege('authenticated', 'public.dm_call_participants', 'SELECT')
          AND NOT has_table_privilege('authenticated', 'public.dm_call_participants', 'INSERT')
          AND NOT has_table_privilege('authenticated', 'public.dm_call_participants', 'UPDATE')
          AND NOT has_table_privilege('authenticated', 'public.dm_call_participants', 'DELETE'),
          'a client reads the table and writes nothing');
SELECT ok(NOT has_table_privilege('anon', 'public.dm_call_participants', 'SELECT'), 'anon reads nothing');
SELECT ok(has_function_privilege('authenticated', 'public.join_dm_call(uuid, text, uuid)', 'EXECUTE')
          AND has_function_privilege('authenticated', 'public.heartbeat_dm_call(uuid)', 'EXECUTE')
          AND has_function_privilege('authenticated', 'public.leave_dm_call(uuid)', 'EXECUTE'),
          'members call join, heartbeat and leave');
SELECT ok(NOT has_function_privilege('anon', 'public.join_dm_call(uuid, text, uuid)', 'EXECUTE')
          AND NOT has_function_privilege('anon', 'public.heartbeat_dm_call(uuid)', 'EXECUTE')
          AND NOT has_function_privilege('anon', 'public.leave_dm_call(uuid)', 'EXECUTE'),
          'anon calls none of them');
SELECT ok(NOT has_function_privilege('authenticated', 'public.sweep_stale_dm_call_participants()', 'EXECUTE')
          AND NOT has_function_privilege('authenticated', 'public.dm_call_participant_announce()', 'EXECUTE'),
          'the sweep and the trigger function are internal');
SELECT is((SELECT count(*)::int FROM cron.job WHERE jobname = 'dm-call-participant-sweep'
             AND schedule = '20 seconds' AND command = 'SELECT public.sweep_stale_dm_call_participants()'), 1,
          'the sweep runs every 20 seconds');

-- Join --------------------------------------------------------------------------------------
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
INSERT INTO out409 VALUES ('msg', public.start_dm_call_message('77777777-0000-0000-0000-000000000007', 'voice')::text);
SELECT lives_ok($q$SELECT public.join_dm_call('77777777-0000-0000-0000-000000000007', 'voice',
                                              (SELECT v::uuid FROM out409 WHERE k = 'msg'))$q$,
                'a participant joins the call');
SELECT tests.clear_authentication();
SELECT is((SELECT jsonb_build_object('call_type', call_type, 'is_caller', is_caller,
                                     'message', system_message_id = (SELECT v::uuid FROM out409 WHERE k = 'msg'))
             FROM public.dm_call_participants
            WHERE conversation_id = '77777777-0000-0000-0000-000000000007'
              AND profile_id = '11111111-0000-0000-0000-000000000001'),
          '{"call_type": "voice", "is_caller": true, "message": true}'::jsonb,
          'the row is the caller''s profile, the caller of the call notice it names');
SELECT results_eq($q$SELECT * FROM pg_temp.membership('dm-call:77777777-0000-0000-0000-000000000007')$q$,
                  $q$VALUES ('joined', '11111111-0000-0000-0000-000000000001', NULL::text)$q$,
                  'the join is broadcast on the call topic');
SELECT is((SELECT jsonb_build_object('private', private, 'conversation', payload ->> 'conversationId',
                                     'callType', payload ->> 'callType', 'isCaller', payload -> 'isCaller',
                                     'message', payload ->> 'systemMessageId' = (SELECT v FROM out409 WHERE k = 'msg'),
                                     'joinedAt', payload ? 'joinedAt')
             FROM realtime.messages WHERE topic = 'dm-call:77777777-0000-0000-0000-000000000007' AND event = 'call-membership'),
          '{"private": true, "conversation": "77777777-0000-0000-0000-000000000007", "callType": "voice",
            "isCaller": true, "message": true, "joinedAt": true}'::jsonb,
          'privately, with the row''s fields');

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT lives_ok($q$SELECT public.join_dm_call('77777777-0000-0000-0000-000000000007', 'voice',
                                              '99999999-0000-0000-0000-000000000009')$q$,
                'the other participant joins naming a message that is no call notice');
SELECT tests.clear_authentication();
SELECT is((SELECT jsonb_build_object('is_caller', is_caller,
                                     'message', system_message_id = (SELECT v::uuid FROM out409 WHERE k = 'msg'))
             FROM public.dm_call_participants
            WHERE conversation_id = '77777777-0000-0000-0000-000000000007'
              AND profile_id = '22222222-0000-0000-0000-000000000002'),
          '{"is_caller": false, "message": true}'::jsonb,
          'and holds the call notice of the member before, not being its caller');

-- Reads -------------------------------------------------------------------------------------
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is((SELECT count(*)::int FROM public.dm_call_participants
            WHERE conversation_id = '77777777-0000-0000-0000-000000000007'), 2, 'a participant reads both rows');
SELECT tests.authenticate_as('cccccccc-0000-0000-0000-000000000003');
SELECT is((SELECT count(*)::int FROM public.dm_call_participants), 0, 'a non-participant reads none');
SELECT tests.authenticate_as_anon();
SELECT throws_ok($q$SELECT count(*) FROM public.dm_call_participants$q$, '42501', NULL, 'anon is refused the table');
SELECT tests.clear_authentication();

-- No client writes, and nobody acts for another ----------------------------------------------
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT throws_ok($q$INSERT INTO public.dm_call_participants (conversation_id, profile_id)
                    VALUES ('40900000-0000-0000-0000-000000000001', '22222222-0000-0000-0000-000000000002')$q$,
                 '42501', NULL, 'a participant cannot insert a row naming another');
SELECT throws_ok($q$INSERT INTO public.dm_call_participants (conversation_id, profile_id)
                    VALUES ('40900000-0000-0000-0000-000000000001', '11111111-0000-0000-0000-000000000001')$q$,
                 '42501', NULL, 'nor its own');
SELECT throws_ok($q$UPDATE public.dm_call_participants SET last_seen_at = now() + interval '1 day'
                     WHERE profile_id = '22222222-0000-0000-0000-000000000002'$q$,
                 '42501', NULL, 'nor update another''s row');
SELECT throws_ok($q$DELETE FROM public.dm_call_participants WHERE profile_id = '22222222-0000-0000-0000-000000000002'$q$,
                 '42501', NULL, 'nor delete it');
SELECT is(public.leave_dm_call('40900000-0000-0000-0000-000000000001'), false,
          'a leave of a call the caller is not in removes nothing');
SELECT tests.clear_authentication();
SELECT is((SELECT count(*)::int FROM public.dm_call_participants
            WHERE conversation_id = '40900000-0000-0000-0000-000000000001'), 0,
          'and no row was written for the group');
SELECT is((SELECT count(*)::int FROM public.dm_call_participants
            WHERE conversation_id = '77777777-0000-0000-0000-000000000007'), 2, 'both DM rows stand');

-- Refusals ----------------------------------------------------------------------------------
SELECT tests.authenticate_as('cccccccc-0000-0000-0000-000000000003');
SELECT throws_ok($q$SELECT public.join_dm_call('77777777-0000-0000-0000-000000000007', 'voice', NULL)$q$,
                 'P0002', 'Conversation not found', 'a non-participant cannot join');
SELECT is(public.heartbeat_dm_call('77777777-0000-0000-0000-000000000007'), false,
          'a non-participant''s heartbeat holds nothing');
SELECT is(public.leave_dm_call('77777777-0000-0000-0000-000000000007'), false,
          'and its leave removes no one');
SELECT throws_ok($q$SELECT public.join_dm_call('40900000-0000-0000-0000-000000000002', 'voice', NULL)$q$,
                 'P0002', 'Conversation not found', 'a member who left the group cannot join its call');
SELECT throws_ok($q$SELECT public.join_dm_call('40900000-0000-0000-0000-000000000001', 'audio', NULL)$q$,
                 '22023', NULL, 'a call type other than voice or video is refused');
SELECT tests.authenticate_as_anon();
SELECT throws_ok($q$SELECT public.join_dm_call('77777777-0000-0000-0000-000000000007', 'voice', NULL)$q$,
                 '42501', NULL, 'anon cannot join');
SELECT tests.clear_authentication();
SELECT is((SELECT count(*)::int FROM public.dm_call_participants
            WHERE profile_id = '33333333-0000-0000-0000-000000000003'), 0, 'mallory holds no row');

-- Heartbeat ---------------------------------------------------------------------------------
UPDATE public.dm_call_participants SET last_seen_at = now() - interval '40 seconds'
 WHERE conversation_id = '77777777-0000-0000-0000-000000000007';
INSERT INTO out409 SELECT 'before_heartbeat', count(*)::text FROM realtime.messages WHERE event = 'call-membership';
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT is(public.heartbeat_dm_call('77777777-0000-0000-0000-000000000007'), true, 'a member''s heartbeat holds its row');
SELECT tests.clear_authentication();
SELECT ok((SELECT last_seen_at >= now() - interval '1 second' FROM public.dm_call_participants
            WHERE conversation_id = '77777777-0000-0000-0000-000000000007'
              AND profile_id = '11111111-0000-0000-0000-000000000001'),
          'and stamps its own row with the database clock');
SELECT ok((SELECT last_seen_at < now() - interval '30 seconds' FROM public.dm_call_participants
            WHERE conversation_id = '77777777-0000-0000-0000-000000000007'
              AND profile_id = '22222222-0000-0000-0000-000000000002'),
          'not the other member''s');
SELECT is((SELECT count(*)::text FROM realtime.messages WHERE event = 'call-membership'),
          (SELECT v FROM out409 WHERE k = 'before_heartbeat'), 'a heartbeat broadcasts nothing');

-- Rejoin ------------------------------------------------------------------------------------
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT public.join_dm_call('77777777-0000-0000-0000-000000000007', 'voice', NULL);
SELECT tests.clear_authentication();
SELECT is((SELECT count(*)::text FROM realtime.messages WHERE event = 'call-membership'),
          (SELECT v FROM out409 WHERE k = 'before_heartbeat'), 'a join that changes nothing broadcasts nothing');
SELECT is((SELECT is_caller FROM public.dm_call_participants
            WHERE conversation_id = '77777777-0000-0000-0000-000000000007'
              AND profile_id = '11111111-0000-0000-0000-000000000001'), true, 'and keeps the caller''s notice');
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT public.join_dm_call('77777777-0000-0000-0000-000000000007', 'video', NULL);
SELECT tests.clear_authentication();
SELECT is((SELECT payload ->> 'callType' FROM realtime.messages
            WHERE event = 'call-membership' AND payload ->> 'type' = 'updated'), 'video',
          'a join that turns video on is broadcast as updated');

-- Leave -------------------------------------------------------------------------------------
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(public.leave_dm_call('77777777-0000-0000-0000-000000000007'), true, 'a member leaves');
SELECT is(public.leave_dm_call('77777777-0000-0000-0000-000000000007'), false, 'once');
SELECT tests.clear_authentication();
SELECT results_eq($q$SELECT type, reason FROM pg_temp.membership('dm-call:77777777-0000-0000-0000-000000000007')
                      WHERE profile = '22222222-0000-0000-0000-000000000002'$q$,
                  $q$VALUES ('joined', NULL::text), ('left', 'left')$q$,
                  'the leave is broadcast as left');

-- Blocks ------------------------------------------------------------------------------------
INSERT INTO public.user_blocks (blocker_id, blocked_user_id) VALUES
  ('22222222-0000-0000-0000-000000000002', '11111111-0000-0000-0000-000000000001');
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT is(public.heartbeat_dm_call('77777777-0000-0000-0000-000000000007'), false,
          'blocked mid-call, the heartbeat answers that the row is gone');
SELECT throws_ok($q$SELECT public.join_dm_call('77777777-0000-0000-0000-000000000007', 'voice', NULL)$q$,
                 'P0001', 'DM_UNDELIVERABLE', 'and a join across the block is refused');
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT throws_ok($q$SELECT public.join_dm_call('77777777-0000-0000-0000-000000000007', 'voice', NULL)$q$,
                 'P0001', 'DM_UNDELIVERABLE', 'for the blocker too');
SELECT tests.clear_authentication();
SELECT is((SELECT count(*)::int FROM public.dm_call_participants
            WHERE conversation_id = '77777777-0000-0000-0000-000000000007'), 0, 'the call is empty');
SELECT results_eq($q$SELECT type, reason FROM pg_temp.membership('dm-call:77777777-0000-0000-0000-000000000007')
                      WHERE profile = '11111111-0000-0000-0000-000000000001' AND type = 'left'$q$,
                  $q$VALUES ('left', 'removed')$q$,
                  'its member is announced as removed');
DELETE FROM public.user_blocks WHERE blocker_id = '22222222-0000-0000-0000-000000000002';

-- Sweep -------------------------------------------------------------------------------------
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT public.join_dm_call('40900000-0000-0000-0000-000000000001', 'voice', NULL);
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT public.join_dm_call('40900000-0000-0000-0000-000000000001', 'voice', NULL);
SELECT tests.authenticate_as('cccccccc-0000-0000-0000-000000000003');
SELECT public.join_dm_call('40900000-0000-0000-0000-000000000001', 'voice', NULL);
SELECT throws_ok($q$SELECT public.sweep_stale_dm_call_participants()$q$, '42501', NULL, 'a client cannot sweep');
SELECT tests.clear_authentication();

UPDATE public.dm_call_participants SET last_seen_at = now() - interval '61 seconds'
 WHERE conversation_id = '40900000-0000-0000-0000-000000000001'
   AND profile_id = '11111111-0000-0000-0000-000000000001';
UPDATE public.dm_call_participants SET last_seen_at = now() - interval '59 seconds'
 WHERE conversation_id = '40900000-0000-0000-0000-000000000001'
   AND profile_id = '22222222-0000-0000-0000-000000000002';
UPDATE public.conversation_participants SET left_at = now()
 WHERE conversation_id = '40900000-0000-0000-0000-000000000001'
   AND user_id = '33333333-0000-0000-0000-000000000003';

SELECT is(public.sweep_stale_dm_call_participants(), 2, 'the sweep removes two rows');
SELECT is(ARRAY(SELECT profile_id::text FROM public.dm_call_participants
                 WHERE conversation_id = '40900000-0000-0000-0000-000000000001'),
          ARRAY['22222222-0000-0000-0000-000000000002'], 'the member seen within 60 s stays');
SELECT results_eq($q$SELECT profile, reason FROM pg_temp.membership('dm-call:40900000-0000-0000-0000-000000000001')
                      WHERE type = 'left' ORDER BY profile$q$,
                  $q$VALUES ('11111111-0000-0000-0000-000000000001', 'timeout'),
                            ('33333333-0000-0000-0000-000000000003', 'removed')$q$,
                  'the member unseen for 60 s leaves on timeout, the one who left the group as removed');
SELECT is(public.sweep_stale_dm_call_participants(), 0, 'a second sweep finds nothing');
SELECT is((SELECT current_setting('harmony.dm_call_left_reason', true)), '', 'the sweep clears its reason');

SELECT tests.authenticate_as('cccccccc-0000-0000-0000-000000000003');
SELECT is(public.heartbeat_dm_call('40900000-0000-0000-0000-000000000001'), false,
          'the member who left the group holds no row');
SELECT is((SELECT count(*)::int FROM public.dm_call_participants), 0, 'nor reads the group''s');
SELECT tests.clear_authentication();

-- Cascade -----------------------------------------------------------------------------------
DELETE FROM public.conversations WHERE id = '40900000-0000-0000-0000-000000000001';
SELECT is((SELECT count(*)::int FROM public.dm_call_participants
            WHERE conversation_id = '40900000-0000-0000-0000-000000000001'), 0,
          'a deleted conversation takes its call rows');
SELECT results_eq($q$SELECT type, reason FROM pg_temp.membership('dm-call:40900000-0000-0000-0000-000000000001')
                      WHERE profile = '22222222-0000-0000-0000-000000000002' ORDER BY type$q$,
                  $q$VALUES ('joined', NULL::text), ('left', 'left')$q$,
                  'and announces them as left');

SELECT * FROM finish();
ROLLBACK;
