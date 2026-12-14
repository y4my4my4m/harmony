-- 20261205200001_presence_platforms.sql: a three-argument (1.9.9) client resuming after its
-- device row went keeps the status chosen on another device.
-- 20261214100003_feed_snapshot.sql: bot_gateway_feeds, where the bot gateway's feeds stopped.
--
-- bob's devices:
--   tab        a client that chooses through presence_set_status; its heartbeats carry no status
--   app99      a three-argument client: its status on every beat, an idle device as 2
--   fresh      another three-argument client, new
--   native     a five-argument client that sends its status on every beat
--
-- chosen() is user_presence.status; shown() the published status; kept() what
-- presence_device_statuses holds for a device.

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(29);

DELETE FROM public.presence_devices WHERE profile_id = '22222222-0000-0000-0000-000000000002';
DELETE FROM public.presence_device_statuses WHERE profile_id = '22222222-0000-0000-0000-000000000002';
DELETE FROM public.user_presence WHERE profile_id = '22222222-0000-0000-0000-000000000002';
DELETE FROM realtime.messages;

CREATE FUNCTION pg_temp.chosen() RETURNS integer LANGUAGE sql AS $$
    SELECT status::integer FROM public.user_presence WHERE profile_id = '22222222-0000-0000-0000-000000000002';
$$;
CREATE FUNCTION pg_temp.shown() RETURNS integer LANGUAGE sql AS $$
    SELECT published_status::integer FROM public.user_presence WHERE profile_id = '22222222-0000-0000-0000-000000000002';
$$;
CREATE FUNCTION pg_temp.kept(p_device text) RETURNS text LANGUAGE sql AS $$
    SELECT COALESCE((SELECT status::text FROM public.presence_device_statuses
                      WHERE profile_id = '22222222-0000-0000-0000-000000000002' AND device_id = p_device), 'none');
$$;
CREATE FUNCTION pg_temp.kept_tuple(p_device text) RETURNS text LANGUAGE sql AS $$
    SELECT ctid::text FROM public.presence_device_statuses
     WHERE profile_id = '22222222-0000-0000-0000-000000000002' AND device_id = p_device;
$$;
CREATE FUNCTION pg_temp.device(p_device text) RETURNS text LANGUAGE sql AS $$
    SELECT COALESCE((SELECT COALESCE(status::text, 'none') || ':' || idle FROM public.presence_devices
                      WHERE profile_id = '22222222-0000-0000-0000-000000000002' AND device_id = p_device), 'gone');
$$;
-- What bob's own devices were told: `chosen` of each presence:update on his user channel, sorted.
CREATE FUNCTION pg_temp.told() RETURNS text LANGUAGE sql AS $$
    SELECT COALESCE(string_agg(payload->>'chosen', ',' ORDER BY payload->>'chosen'), '') FROM realtime.messages
     WHERE topic = 'user:22222222-0000-0000-0000-000000000002'
       AND payload->>'user_id' = '22222222-0000-0000-0000-000000000002'
       AND payload ? 'chosen';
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
CREATE FUNCTION pg_temp.tab_beat() RETURNS integer LANGUAGE sql AS $$
    SELECT pg_temp.as_bob(format(
        'SELECT public.presence_heartbeat(p_device_id => %L, p_platform => %L, p_idle => false)', 'tab', 'web'));
$$;
CREATE FUNCTION pg_temp.old_beat(p_device text, p_status integer) RETURNS integer LANGUAGE sql AS $$
    SELECT pg_temp.as_bob(format('SELECT public.presence_heartbeat(%L, %s::smallint, false)', p_device, p_status));
$$;
CREATE FUNCTION pg_temp.native_beat(p_status integer) RETURNS integer LANGUAGE sql AS $$
    SELECT pg_temp.as_bob(format(
        'SELECT public.presence_heartbeat(%L, %s::smallint, true, %L, false)', 'native', p_status, 'mobile'));
$$;
CREATE FUNCTION pg_temp.choose(p_status integer) RETURNS integer LANGUAGE sql AS $$
    SELECT pg_temp.as_bob(format('SELECT 0 FROM public.presence_set_status(%s::smallint)', p_status));
$$;
CREATE FUNCTION pg_temp.offline(p_device text) RETURNS integer LANGUAGE sql AS $$
    SELECT pg_temp.as_bob(format('SELECT 0 FROM public.presence_offline(%L)', p_device));
$$;
-- The device silent past 150 s, then the sweep.
CREATE FUNCTION pg_temp.lapse(p_device text) RETURNS integer LANGUAGE sql AS $$
    UPDATE public.presence_devices SET last_seen_at = now() - interval '151 seconds'
     WHERE profile_id = '22222222-0000-0000-0000-000000000002' AND device_id = p_device;
    UPDATE public.user_presence SET published_at = published_at - interval '2 seconds';
    SELECT public.presence_sweep();
$$;

SELECT pg_temp.tab_beat();
SELECT pg_temp.old_beat('app99', 1);
SELECT is(pg_temp.kept('app99'), '1', 'the 1.9.9 app''s status is kept for its device');

-- Do not disturb chosen on the tab while the app is backgrounded past 150 s.
SELECT pg_temp.choose(3);
SELECT pg_temp.lapse('app99');
SELECT is(pg_temp.device('app99') || ' ' || pg_temp.kept('app99'), 'gone 1',
          'the sweep drops the app''s device row, not its kept status');
SELECT is(pg_temp.old_beat('app99', 1), 3, 'the app resumes with the online it sent before: do not disturb answers');
SELECT is(pg_temp.chosen() || ':' || pg_temp.shown(), '3:3', 'and stands for others');

-- Invisible chosen on the tab while the app sat in its own auto-offline.
SELECT pg_temp.offline('app99');
SELECT pg_temp.choose(4);
SELECT is(pg_temp.device('app99') || ' ' || pg_temp.kept('app99'), 'gone 1', 'presence_offline keeps it too');
SELECT is(pg_temp.old_beat('app99', 1), 4, 'back from presence_offline with the same online: invisible answers');
SELECT is(pg_temp.chosen() || ':' || pg_temp.shown(), '4:0', 'and bob stays offline to others');

-- A repeated status writes nothing.
CREATE TEMP TABLE before_beat AS SELECT pg_temp.kept_tuple('app99') AS tuple;
SELECT pg_temp.old_beat('app99', 1);
SELECT is(pg_temp.kept_tuple('app99'), (SELECT tuple FROM before_beat), 'a repeated status leaves the kept row unwritten');

-- Idle after a lapse: away after the online it sent before marks the device idle.
SELECT pg_temp.lapse('app99');
SELECT pg_temp.old_beat('app99', 2);
SELECT is(pg_temp.chosen() || ' ' || pg_temp.device('app99') || ' ' || pg_temp.kept('app99'), '4 1:true 1',
          'the app idle on resuming: the device idle, invisible stands');

-- A status picked on the 1.9.9 app is a choice, also when it is picked during a lapse.
SELECT is(pg_temp.old_beat('app99', 3), 3, 'do not disturb picked on the app is a choice');
SELECT is(pg_temp.kept('app99'), '3', 'and is kept');
SELECT pg_temp.offline('app99');
SELECT is(pg_temp.old_beat('app99', 1) || ':' || pg_temp.shown(), '1:1',
          'online picked there while it was offline is a choice when it comes back');
SELECT pg_temp.lapse('app99');
SELECT is(pg_temp.old_beat('app99', 4) || ':' || pg_temp.shown(), '4:0', 'invisible after a lapse likewise');
SELECT is(pg_temp.told(), '1,3,3,4,4', 'bob''s devices are told each choice once');

-- A new 1.9.9 device's first beat chooses nothing; its next different status is a choice.
SELECT pg_temp.choose(3);
SELECT is(pg_temp.old_beat('fresh', 1), 3, 'a new 1.9.9 tab opening online: do not disturb answers');
SELECT is(pg_temp.chosen() || ' ' || pg_temp.kept('fresh'), '3 1', 'the choice stands, and the tab''s online is kept');
SELECT is(pg_temp.old_beat('fresh', 4), 4, 'invisible picked on it next is a choice');

-- A five-argument client keeps nothing there.
SELECT pg_temp.native_beat(1);
SELECT is(pg_temp.kept('native'), 'none', 'a five-argument client''s status is not kept past its device row');

-- At most 20 kept devices per profile; the beating one stays.
SELECT count(*) FROM (SELECT pg_temp.old_beat('cap-' || g, 1) FROM generate_series(1, 25) g) s;
SELECT is((SELECT count(*)::integer FROM public.presence_device_statuses
            WHERE profile_id = '22222222-0000-0000-0000-000000000002'), 20, 'a profile keeps at most 20 devices');
SELECT is(pg_temp.kept('cap-25'), '1', 'the device that beat last is among them');

-- Grants.
SELECT ok(NOT has_table_privilege('authenticated', 'public.presence_device_statuses', 'SELECT')
          AND NOT has_table_privilege('anon', 'public.presence_device_statuses', 'SELECT')
          AND NOT has_table_privilege('authenticated', 'public.presence_device_statuses', 'INSERT'),
          'clients reach the kept statuses only through presence_heartbeat');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.presence_device_statuses'::regclass),
          'row level security is on');

-- An account's deletion takes its kept statuses.
SELECT is((SELECT confdeltype::text FROM pg_constraint
            WHERE conrelid = 'public.presence_device_statuses'::regclass AND contype = 'f'), 'c',
          'kept statuses go with their profile');

-- bot_gateway_feeds, written as the gateway writes it: a PostgREST upsert as service_role.
SET LOCAL ROLE service_role;
INSERT INTO public.bot_gateway_feeds (gateway, feed, position, state, saved_at)
VALUES ('default', 'thread_state_changes', '2026-12-03T10:00:00.123456Z',
        '{"floor": 1764756000000000, "seen": [["00000000-0000-0000-0000-000000000001", 1764756000123456]], "held": []}', now())
ON CONFLICT (gateway, feed) DO UPDATE SET position = EXCLUDED.position, state = EXCLUDED.state, saved_at = EXCLUDED.saved_at;
INSERT INTO public.bot_gateway_feeds (gateway, feed, position, state, saved_at)
VALUES ('default', 'thread_state_changes', '2026-12-03T10:00:01.000001Z', '{"floor": 1764756000000000}', now())
ON CONFLICT (gateway, feed) DO UPDATE SET position = EXCLUDED.position, state = EXCLUDED.state, saved_at = EXCLUDED.saved_at;
INSERT INTO public.bot_gateway_feeds (gateway, feed, position, state, saved_at)
VALUES ('e2e-1', 'thread_state_changes', '2026-12-03T09:00:00Z', '{}', now());
RESET ROLE;
SELECT is((SELECT to_jsonb(position)::text FROM public.bot_gateway_feeds
            WHERE gateway = 'default' AND feed = 'thread_state_changes'),
          '"2026-12-03T10:00:01.000001+00:00"', 'service_role saves a position, microseconds kept, one row per gateway and feed');
SELECT is((SELECT count(*)::integer FROM public.bot_gateway_feeds WHERE feed = 'thread_state_changes'), 2,
          'each gateway name keeps its own');
SELECT throws_ok($q$INSERT INTO public.bot_gateway_feeds (gateway, feed, position, state) VALUES ('x', 'f', now(), '[]')$q$,
                 '23514', NULL, 'state is an object');
SELECT ok(NOT has_table_privilege('authenticated', 'public.bot_gateway_feeds', 'SELECT')
          AND NOT has_table_privilege('anon', 'public.bot_gateway_feeds', 'SELECT')
          AND NOT has_table_privilege('authenticated', 'public.bot_gateway_feeds', 'INSERT'),
          'no client role reads or writes feed positions');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.bot_gateway_feeds'::regclass),
          'row level security is on');
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT throws_ok($q$SELECT 1 FROM public.bot_gateway_feeds$q$, '42501', NULL, 'a signed-in user is refused');
SELECT tests.clear_authentication();

SELECT * FROM finish();
ROLLBACK;
