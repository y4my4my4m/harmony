-- 20261205200001_presence_platforms.sql: the chosen status belongs to the account.
--
-- bob's devices:
--   tab-a, tab-b  clients that choose through presence_set_status; their heartbeats carry no status
--   old           a three-argument client: its status on every beat, an idle device as 2
--   app           a five-argument client that sends its status on every beat
--
-- chosen() is user_presence.status; shown() the published status.

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(42);

DELETE FROM public.presence_devices WHERE profile_id = '22222222-0000-0000-0000-000000000002';
DELETE FROM public.user_presence WHERE profile_id = '22222222-0000-0000-0000-000000000002';
DELETE FROM realtime.messages;

CREATE FUNCTION pg_temp.chosen() RETURNS integer LANGUAGE sql AS $$
    SELECT status::integer FROM public.user_presence WHERE profile_id = '22222222-0000-0000-0000-000000000002';
$$;
CREATE FUNCTION pg_temp.shown() RETURNS integer LANGUAGE sql AS $$
    SELECT published_status::integer FROM public.user_presence WHERE profile_id = '22222222-0000-0000-0000-000000000002';
$$;
CREATE FUNCTION pg_temp.device(p_device text) RETURNS text LANGUAGE sql AS $$
    SELECT COALESCE(status::text, 'none') || ':' || idle FROM public.presence_devices
     WHERE profile_id = '22222222-0000-0000-0000-000000000002' AND device_id = p_device;
$$;
-- What bob's own devices were told: `chosen` of each presence:update on his user channel, sorted.
CREATE FUNCTION pg_temp.told() RETURNS text LANGUAGE sql AS $$
    SELECT COALESCE(string_agg(payload->>'chosen', ',' ORDER BY payload->>'chosen'), '') FROM realtime.messages
     WHERE topic = 'user:22222222-0000-0000-0000-000000000002'
       AND payload->>'user_id' = '22222222-0000-0000-0000-000000000002';
$$;
-- One transaction: now() stands still, so the once-a-second publish limit is reset by hand.
CREATE FUNCTION pg_temp.as_bob(p_sql text) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE v integer;
BEGIN
    UPDATE public.user_presence SET published_at = published_at - interval '2 seconds';
    PERFORM tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
    EXECUTE p_sql INTO v;
    PERFORM tests.clear_authentication();
    RETURN v;
END;
$$;
-- A heartbeat without a status, from a client that chooses through presence_set_status.
CREATE FUNCTION pg_temp.beat(p_device text, p_idle boolean DEFAULT false) RETURNS integer LANGUAGE sql AS $$
    SELECT pg_temp.as_bob(format(
        'SELECT public.presence_heartbeat(p_device_id => %L, p_platform => %L, p_idle => %L)', p_device, 'web', p_idle));
$$;
CREATE FUNCTION pg_temp.old_beat(p_status integer) RETURNS integer LANGUAGE sql AS $$
    SELECT pg_temp.as_bob(format('SELECT public.presence_heartbeat(%L, %s::smallint, false)', 'old', p_status));
$$;
CREATE FUNCTION pg_temp.app_beat(p_status integer, p_idle boolean DEFAULT false) RETURNS integer LANGUAGE sql AS $$
    SELECT pg_temp.as_bob(format(
        'SELECT public.presence_heartbeat(%L, %s::smallint, true, %L, %L)', 'app', p_status, 'mobile', p_idle));
$$;
CREATE FUNCTION pg_temp.choose(p_status integer) RETURNS integer LANGUAGE sql AS $$
    SELECT pg_temp.as_bob(format('SELECT 0 FROM public.presence_set_status(%s::smallint)', p_status));
$$;

-- presence_set_status
SELECT is(pg_temp.beat('tab-a'), 1, 'a first heartbeat without a status: online, and it answers the chosen status');
SELECT is(pg_temp.device('tab-a'), 'none:false', 'the device holds no status of its own');
SELECT pg_temp.choose(3);
SELECT is(pg_temp.chosen(), 3, 'presence_set_status: do not disturb');
SELECT is(pg_temp.shown(), 3, 'published at once');
SELECT is(pg_temp.told(), '3', 'bob''s own devices are told the choice');
SELECT is((SELECT payload->>'status' FROM realtime.messages
            WHERE topic = 'user:22222222-0000-0000-0000-000000000002' AND payload->>'chosen' = '3'),
          '3', 'with the state others read');
SELECT pg_temp.choose(3);
SELECT is(pg_temp.told(), '3', 'the same choice again tells nothing');

-- A second device opens and keeps checking in: the choice stands.
SELECT is(pg_temp.beat('tab-b'), 3, 'a second tab''s first heartbeat answers do not disturb');
SELECT is(pg_temp.beat('tab-b'), 3, 'and its next');
SELECT is(pg_temp.beat('tab-a', true), 3, 'the first tab goes idle');
SELECT is(pg_temp.chosen(), 3, 'heartbeats without a status leave the choice');

SELECT pg_temp.choose(4);
SELECT is(pg_temp.beat('tab-a') || ':' || pg_temp.shown(), '4:0', 'invisible, chosen on one tab: offline to others, and the other tab reads 4');
SELECT pg_temp.choose(2);
SELECT is(pg_temp.beat('tab-b') || ':' || pg_temp.shown(), '2:2', 'away by choice holds with an active tab beside it');

-- A three-argument client shows the status it sends and reads none back: a status that differs
-- from the one its device sent before is a choice; a device's first status is not.
SELECT is(pg_temp.old_beat(1) || ':' || pg_temp.shown(), '2:2', 'away chosen on a tab: an old client opening online chooses nothing');
SELECT pg_temp.choose(3);
SELECT is(pg_temp.old_beat(1), 3, 'do not disturb chosen on a tab after it: the old client''s online answers it');
SELECT is(pg_temp.chosen(), 3, 'its repeated online chooses nothing');
SELECT pg_temp.old_beat(2);
SELECT is(pg_temp.chosen() || ' ' || pg_temp.device('old'), '3 1:true', 'its away after online marks that device idle; the choice stands');
SELECT pg_temp.old_beat(1);
SELECT is(pg_temp.chosen() || ' ' || pg_temp.device('old'), '3 1:false', 'back from idle: active, and the choice stands');
SELECT pg_temp.old_beat(4);
SELECT is(pg_temp.chosen() || ':' || pg_temp.shown(), '4:0', 'a status changed on the old client is a choice');
SELECT is(pg_temp.told(), '2,3,3,4,4', 'told to bob''s devices like any other: five changes so far');
SELECT pg_temp.old_beat(2);
SELECT is(pg_temp.chosen() || ' ' || pg_temp.device('old'), '2 2:false', 'away after invisible is a choice, not idle');
SELECT pg_temp.old_beat(1);
SELECT is(pg_temp.chosen(), 1, 'and online after it clears it');

-- Its idle is that device's: away to others only with every device idle.
SELECT pg_temp.old_beat(2);
SELECT is(pg_temp.shown(), 1, 'the old client idle beside active tabs: online');
SELECT pg_temp.beat('tab-a', true);
SELECT pg_temp.beat('tab-b', true);
SELECT is(pg_temp.chosen() || ':' || pg_temp.shown(), '1:2', 'every device idle: away, chosen online');
SELECT pg_temp.beat('tab-a');
SELECT pg_temp.old_beat(1);

-- A five-argument client that sends its status on every beat.
SELECT pg_temp.choose(3);
SELECT is(pg_temp.app_beat(1), 3, 'its first heartbeat with a stale online answers do not disturb');
SELECT pg_temp.app_beat(1, true);
SELECT is(pg_temp.chosen() || ' ' || pg_temp.device('app'), '3 1:true', 'repeated, idle by its flag: no choice');
SELECT pg_temp.app_beat(2);
SELECT is(pg_temp.chosen() || ' ' || pg_temp.device('app'), '2 2:false', 'its away is a choice: it sends idle apart');
SELECT pg_temp.app_beat(1);
SELECT is(pg_temp.chosen(), 1, 'and online after it');

-- A device row gone (presence_offline, the sweep): the next beat is compared with the status
-- the device sent before it went.
SELECT pg_temp.choose(3);
SELECT pg_temp.as_bob($q$SELECT 0 FROM public.presence_offline('old')$q$);
SELECT is(pg_temp.old_beat(4) || ':' || pg_temp.shown(), '4:0',
          'an old client back after presence_offline with the invisible picked there: chosen, offline to others');
SELECT pg_temp.choose(1);
SELECT pg_temp.as_bob($q$SELECT 0 FROM public.presence_offline('old')$q$);
SELECT pg_temp.old_beat(2);
SELECT is(pg_temp.chosen() || ' ' || pg_temp.device('old'), '2 2:false', 'its away after the invisible it sent before is a choice');
SELECT pg_temp.old_beat(3);
SELECT is(pg_temp.chosen() || ':' || pg_temp.shown() || ' ' || pg_temp.device('old'), '3:3 3:false',
          'do not disturb picked there next is a choice');
SELECT pg_temp.as_bob($q$SELECT 0 FROM public.presence_offline('old')$q$);
SELECT pg_temp.old_beat(2);
SELECT pg_temp.old_beat(4);
SELECT is(pg_temp.chosen() || ':' || pg_temp.shown(), '4:0', 'and invisible');

-- Device rows from before 20261205200001 hold no status.
SELECT pg_temp.choose(3);
UPDATE public.presence_devices SET status = NULL, idle = false
 WHERE profile_id = '22222222-0000-0000-0000-000000000002' AND device_id IN ('old', 'app');
DELETE FROM public.presence_device_statuses WHERE profile_id = '22222222-0000-0000-0000-000000000002';
SELECT is(pg_temp.old_beat(1) || ':' || pg_temp.shown(), '3:3', 'an old client''s next beat on such a row chooses nothing');
SELECT is(pg_temp.app_beat(1), 3, 'nor does a five-argument client''s');

-- An account's first heartbeat ever takes the status it carries.
DELETE FROM public.presence_devices WHERE profile_id = '22222222-0000-0000-0000-000000000002';
DELETE FROM public.presence_device_statuses WHERE profile_id = '22222222-0000-0000-0000-000000000002';
DELETE FROM public.user_presence WHERE profile_id = '22222222-0000-0000-0000-000000000002';
SELECT is(pg_temp.old_beat(3), 3, 'no presence row yet: an old client''s status starts it');
DELETE FROM public.presence_devices WHERE profile_id = '22222222-0000-0000-0000-000000000002';
DELETE FROM public.presence_device_statuses WHERE profile_id = '22222222-0000-0000-0000-000000000002';
DELETE FROM public.user_presence WHERE profile_id = '22222222-0000-0000-0000-000000000002';
SELECT is(pg_temp.old_beat(2) || ' ' || pg_temp.device('old'), '1 none:true', 'its away starts it online, the device idle');

-- Refusals and grants.
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT throws_ok($q$SELECT public.presence_set_status(0::smallint)$q$, '22023'::char(5), NULL, 'presence_set_status refuses offline');
SELECT throws_ok($q$SELECT public.presence_set_status(5::smallint)$q$, '22023'::char(5), NULL, 'and a status past invisible');
SELECT throws_ok($q$SELECT public.presence_set_status(NULL)$q$, '22023'::char(5), NULL, 'and no status');
SELECT throws_ok($q$SELECT public.presence_heartbeat('tab-a', 5::smallint, false, 'web', false)$q$,
    '22023'::char(5), NULL, 'presence_heartbeat refuses a status past invisible');
SELECT tests.clear_authentication();
SELECT tests.authenticate_as_anon();
SELECT throws_ok($q$SELECT public.presence_set_status(1::smallint)$q$, '42501'::char(5), NULL, 'anon chooses nothing');
SELECT tests.clear_authentication();
SELECT ok(has_function_privilege('authenticated', 'public.presence_set_status(smallint)', 'EXECUTE')
          AND NOT has_function_privilege('anon', 'public.presence_set_status(smallint)', 'EXECUTE')
          AND NOT has_function_privilege('authenticated', 'public.presence_choose(uuid, smallint)', 'EXECUTE')
          AND NOT has_function_privilege('anon', 'public.presence_choose(uuid, smallint)', 'EXECUTE'),
          'signed-in users call presence_set_status; presence_choose is not theirs to call');

SELECT * FROM finish();
ROLLBACK;
