-- 20261205200001_presence_platforms.sql: presence combined across devices as Discord does.
--
-- bob's devices: phone (mobile), laptop (desktop). alice shares server_1 and DM 7777 with bob.
-- Each step reads bob's published state as status:phone.

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(22);

DELETE FROM public.presence_devices WHERE profile_id = '22222222-0000-0000-0000-000000000002';
DELETE FROM public.user_presence WHERE profile_id = '22222222-0000-0000-0000-000000000002';
DELETE FROM realtime.messages;

-- One transaction: now() stands still, so the once-a-second publish limit is reset by hand.
CREATE FUNCTION pg_temp.shown() RETURNS text LANGUAGE sql AS $$
    SELECT published_status || ':' || published_mobile
      FROM public.user_presence WHERE profile_id = '22222222-0000-0000-0000-000000000002';
$$;
CREATE FUNCTION pg_temp.step(p_device text, p_status integer, p_platform text, p_idle boolean)
RETURNS text LANGUAGE plpgsql AS $$
BEGIN
    UPDATE public.user_presence SET published_at = published_at - interval '2 seconds';
    PERFORM tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
    PERFORM public.presence_heartbeat(p_device, p_status::smallint, false, p_platform, p_idle);
    PERFORM tests.clear_authentication();
    RETURN pg_temp.shown();
END;
$$;

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT throws_ok($q$SELECT public.presence_heartbeat('tv', 1::smallint, false, 'tv', false)$q$,
    '22023'::char(5), NULL, 'a platform outside desktop, web and mobile is refused');
SELECT lives_ok($q$SELECT public.presence_heartbeat('phone', 1::smallint, true)$q$,
    'the three-argument heartbeat of older apps still works');
SELECT tests.clear_authentication();
SELECT is((SELECT platform || ':' || idle FROM public.presence_devices
            WHERE profile_id = '22222222-0000-0000-0000-000000000002' AND device_id = 'phone'),
          'mobile:false', 'its phone flag reads as the mobile platform, not idle');
SELECT is(pg_temp.shown(), '1:true', 'online from a phone alone shows the phone');
SELECT is((SELECT payload->>'is_mobile' FROM realtime.messages
            WHERE topic = 'user:11111111-0000-0000-0000-000000000001'
              AND payload->>'user_id' = '22222222-0000-0000-0000-000000000002'),
          'true', 'and his DM partner is told so');

SELECT is(pg_temp.step('laptop', 1, 'desktop', false), '1:false', 'an active laptop as well: no phone');
SELECT is(pg_temp.step('laptop', 1, 'desktop', true), '1:true',
    'the laptop idle and the phone active: online, from the phone');
SELECT is(pg_temp.step('phone', 1, 'mobile', true), '2:false', 'every device idle: away');
SELECT is(pg_temp.step('laptop', 1, 'desktop', false), '1:false', 'back at the laptop: online');
SELECT is(pg_temp.step('laptop', 1, 'desktop', true), '2:false',
    'the laptop idle again beside the idle phone: away');
SELECT is(pg_temp.step('phone', 3, 'mobile', false), '3:false', 'busy on the phone: busy, no phone');
SELECT is(pg_temp.step('phone', 2, 'mobile', false), '2:false', 'away by choice on the phone: away, no phone');
SELECT is(pg_temp.step('phone', 4, 'mobile', false), '0:false', 'invisible: offline');
SELECT is(pg_temp.step('phone', 1, 'mobile', false), '1:true', 'online on the phone again');

-- presence_show_mobile: the profile owner turns the phone off; the change publishes at once.
UPDATE public.user_presence SET published_at = published_at - interval '2 seconds';
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
UPDATE public.profiles SET presence_show_mobile = false WHERE id = '22222222-0000-0000-0000-000000000002';
SELECT results_eq(
    $q$SELECT status, is_mobile FROM public.get_presence(ARRAY['22222222-0000-0000-0000-000000000002']::uuid[])$q$,
    $q$VALUES (1::smallint, true)$q$,
    'bob still reads his own phone');
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT results_eq(
    $q$SELECT status, is_mobile FROM public.get_presence(ARRAY['22222222-0000-0000-0000-000000000002']::uuid[])$q$,
    $q$VALUES (1::smallint, false)$q$,
    'with the phone turned off, alice sees bob online without it');
SELECT tests.clear_authentication();
UPDATE public.user_presence SET published_at = published_at - interval '2 seconds';
UPDATE public.profiles SET presence_show_mobile = true WHERE id = '22222222-0000-0000-0000-000000000002';
SELECT is(pg_temp.shown(), '1:true', 'turned back on, the phone shows again');

-- presence_sweep publishes a change the once-a-second limit held back, then drops dead devices.
UPDATE public.user_presence SET published_at = now();
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT public.presence_heartbeat('phone', 1::smallint, false, 'mobile', true);
SELECT tests.clear_authentication();
SELECT is(pg_temp.shown(), '1:true', 'an idle phone within a second of the last publish waits');
UPDATE public.user_presence SET published_at = published_at - interval '2 seconds';
SELECT cmp_ok(public.presence_sweep(), '>=', 1, 'the sweep publishes it');
SELECT is(pg_temp.shown(), '2:false', 'as away');
UPDATE public.user_presence SET published_at = published_at - interval '2 seconds';
UPDATE public.presence_devices SET last_seen_at = now() - interval '391 seconds'
 WHERE profile_id = '22222222-0000-0000-0000-000000000002';
SELECT public.presence_sweep();
SELECT is(pg_temp.shown(), '0:false', 'idle devices silent for 390 s leave bob offline');

SELECT ok(has_function_privilege('authenticated', 'public.presence_heartbeat(text, smallint, boolean, text, boolean)', 'EXECUTE')
          AND NOT has_function_privilege('anon', 'public.presence_heartbeat(text, smallint, boolean, text, boolean)', 'EXECUTE')
          AND NOT has_function_privilege('authenticated', 'public.presence_state(uuid)', 'EXECUTE')
          AND NOT has_function_privilege('authenticated', 'public.presence_show_mobile_changed()', 'EXECUTE'),
          'signed-in users heartbeat; presence_state and the trigger function are not theirs to call');

SELECT * FROM finish();
ROLLBACK;
