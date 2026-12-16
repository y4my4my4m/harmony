-- 20261205200001_presence_platforms.sql and 20261216100004_presence_idle_window.sql: a device is
-- live 150 s after its last heartbeat, 390 s when idle (an idle client beats every 300 s), for
-- presence_state, presence_publish, presence_sweep and @here alike. drive_owner_json of a remote
-- profile carries only the emoji its own instance sent.
--
-- bob (server_1 member) is the subject; alice owns server_1 and posts @here.

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(24);

DELETE FROM public.presence_devices;
DELETE FROM public.user_presence;
DELETE FROM realtime.messages;
UPDATE public.server_automod_rules SET enabled = false
 WHERE server_id = '55555555-0000-0000-0000-000000000005';

INSERT INTO public.user_presence (profile_id, status, online, published_status, published_at)
VALUES ('22222222-0000-0000-0000-000000000002', 1, true, 1, now() - interval '1 hour');

-- bob's devices: (device, idle, seconds since its last heartbeat).
CREATE FUNCTION pg_temp.devices(p_devices jsonb) RETURNS void LANGUAGE sql AS $fn$
    DELETE FROM public.presence_devices WHERE profile_id = '22222222-0000-0000-0000-000000000002';
    INSERT INTO public.presence_devices (profile_id, device_id, platform, idle, last_seen_at)
    SELECT '22222222-0000-0000-0000-000000000002', d->>0, 'desktop', (d->>1)::boolean,
           now() - make_interval(secs => (d->>2)::int)
      FROM jsonb_array_elements(p_devices) d;
$fn$;
CREATE FUNCTION pg_temp.state() RETURNS text LANGUAGE sql AS $fn$
    SELECT s.online || ':' || s.status FROM public.presence_state('22222222-0000-0000-0000-000000000002') s;
$fn$;
CREATE FUNCTION pg_temp.shown() RETURNS text LANGUAGE sql AS $fn$
    SELECT online || ':' || published_status FROM public.user_presence
     WHERE profile_id = '22222222-0000-0000-0000-000000000002';
$fn$;
CREATE FUNCTION pg_temp.sweep() RETURNS text LANGUAGE sql AS $fn$
    UPDATE public.user_presence SET published_at = now() - interval '1 hour';
    SELECT public.presence_sweep();
    SELECT pg_temp.shown();
$fn$;
CREATE FUNCTION pg_temp.here_reaches_bob() RETURNS boolean LANGUAGE plpgsql AS $fn$
DECLARE
    v uuid;
BEGIN
    INSERT INTO public.messages (channel_id, user_id, content)
    VALUES ('66666666-0000-0000-0000-000000000006', '11111111-0000-0000-0000-000000000001',
            '[{"type":"text","text":"standup "},{"type":"role_mention","roleId":"here","roleName":"here","roleColor":null}]')
    RETURNING id INTO v;
    RETURN EXISTS (SELECT 1 FROM public.notifications n
                    WHERE n.type = 'mention' AND n.user_id = '22222222-0000-0000-0000-000000000002'
                      AND n.data->>'message_id' = v::text AND n.data->>'is_here' = 'true');
END;
$fn$;

-- presence_state.
SELECT pg_temp.devices('[["laptop", true, 300]]');
SELECT is(pg_temp.state(), 'true:2', 'an idle device last heard 300 s ago is live: away');
SELECT pg_temp.devices('[["laptop", true, 389]]');
SELECT is(pg_temp.state(), 'true:2', 'and 389 s ago');
SELECT pg_temp.devices('[["laptop", true, 391]]');
SELECT is(pg_temp.state(), 'false:0', 'not 391 s ago');
SELECT pg_temp.devices('[["laptop", false, 149]]');
SELECT is(pg_temp.state(), 'true:1', 'an active device is live 149 s after its last heartbeat');
SELECT pg_temp.devices('[["laptop", false, 151]]');
SELECT is(pg_temp.state(), 'false:0', 'and not 151 s after it');
SELECT pg_temp.devices('[["laptop", true, 300], ["phone", false, 200]]');
SELECT is(pg_temp.state(), 'true:2', 'an active device past its window leaves the idle one: away');

-- presence_sweep keeps an idle device for 390 s and publishes what presence_state reads.
SELECT pg_temp.devices('[["laptop", true, 300], ["phone", false, 200], ["tab", true, 391]]');
SELECT is(pg_temp.sweep(), 'true:2', 'the sweep leaves bob away, not offline');
SELECT is((SELECT array_agg(device_id ORDER BY device_id) FROM public.presence_devices
            WHERE profile_id = '22222222-0000-0000-0000-000000000002'),
          ARRAY['laptop'], 'and drops the active device past 150 s and the idle one past 390 s');
SELECT pg_temp.devices('[["laptop", true, 391]]');
SELECT is(pg_temp.sweep(), 'false:0', 'an idle device past 390 s: offline');

-- presence_publish reads the same state as presence_state for every mix.
CREATE TEMP TABLE mixes (k int, devices jsonb);
INSERT INTO mixes VALUES
    (1, '[["a", true, 300]]'), (2, '[["a", true, 391]]'), (3, '[["a", false, 200]]'),
    (4, '[["a", false, 10], ["b", true, 300]]'), (5, '[["a", true, 10], ["b", false, 151]]'),
    (6, '[["a", true, 389], ["b", true, 10]]'), (7, '[]');
CREATE TEMP TABLE publish_check (k int, published text, state text);
DO $$
DECLARE
    m record;
BEGIN
    FOR m IN SELECT * FROM mixes ORDER BY k LOOP
        PERFORM pg_temp.devices(m.devices);
        UPDATE public.user_presence SET published_at = now() - interval '1 hour', published_status = 3
         WHERE profile_id = '22222222-0000-0000-0000-000000000002';
        PERFORM public.presence_publish('22222222-0000-0000-0000-000000000002');
        INSERT INTO publish_check
        SELECT m.k, up.online || ':' || up.published_status || ':' || up.published_mobile,
               s.online || ':' || s.status || ':' || s.mobile
          FROM public.user_presence up
         CROSS JOIN LATERAL public.presence_state(up.profile_id) s
         WHERE up.profile_id = '22222222-0000-0000-0000-000000000002';
    END LOOP;
END;
$$;
SELECT is_empty($q$SELECT * FROM publish_check WHERE published <> state$q$,
                'presence_publish publishes presence_state''s state');
SELECT is((SELECT string_agg(published, ' ' ORDER BY k) FROM publish_check),
          'true:2:false false:0:false false:0:false true:1:false true:2:false true:2:false false:0:false',
          'away, offline, offline, online, away, away, offline');

-- @here counts the devices presence_state counts.
SELECT pg_temp.devices('[["laptop", true, 300]]');
SELECT ok(pg_temp.here_reaches_bob(), '@here reaches a member idle on a device last heard 300 s ago');
SELECT pg_temp.devices('[["laptop", true, 391]]');
SELECT ok(NOT pg_temp.here_reaches_bob(), 'not one last heard 391 s ago');
SELECT pg_temp.devices('[["laptop", false, 151]]');
SELECT ok(NOT pg_temp.here_reaches_bob(), 'nor an active device last heard 151 s ago');

-- presence_heartbeat: the 1.9.9 three-argument call, and the 20-device cap.
SELECT pg_temp.devices('[]');
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(public.presence_heartbeat('old', 1::smallint, false), 1::smallint,
          'a three-argument heartbeat answers the chosen status');
SELECT is(public.presence_heartbeat('old', 2::smallint, false), 1::smallint, 'its away is an idle device');
SELECT tests.clear_authentication();
SELECT is((SELECT idle FROM public.presence_devices
            WHERE profile_id = '22222222-0000-0000-0000-000000000002' AND device_id = 'old'),
          true, 'and marks the device idle');

SELECT pg_temp.devices((SELECT jsonb_agg(jsonb_build_array('d' || g, false, g)) FROM generate_series(1, 20) g));
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT public.presence_heartbeat('d1', NULL, false, 'desktop', false);
SELECT tests.clear_authentication();
SELECT is((SELECT count(*)::integer FROM public.presence_devices
            WHERE profile_id = '22222222-0000-0000-0000-000000000002'), 20,
          'a known device beating beside 19 others removes none');
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT public.presence_heartbeat('d21', NULL, false, 'desktop', false);
SELECT tests.clear_authentication();
SELECT is((SELECT array_agg(device_id ORDER BY device_id) FILTER (WHERE device_id IN ('d20', 'd21'))
             || count(*)::text
             FROM public.presence_devices WHERE profile_id = '22222222-0000-0000-0000-000000000002'),
          ARRAY['d21', '20'], 'a new device takes the place of the oldest: 20 in all');

-- drive_owner_json: this instance's emoji f450 for a local name only.
INSERT INTO public.emojis (name, url, scope) VALUES ('f450', 'https://here.test/f450.png', 'instance');
INSERT INTO public.profiles (id, username, display_name, is_local, domain, federation_metadata) VALUES
  ('f4500000-0000-0000-0000-000000000001', 'remote450', 'Alice :f450:', false, 'remote.test', NULL),
  ('f4500000-0000-0000-0000-000000000002', 'pinned450', 'Carol :f450: :wave:', false, 'remote.test',
   '{"display_name_emojis": [{"name": "wave", "url": "https://remote.test/wave.png"}]}');
UPDATE public.profiles SET display_name = 'Bob :f450:' WHERE id = '22222222-0000-0000-0000-000000000002';
SELECT is(public.drive_owner_json('f4500000-0000-0000-0000-000000000001') -> 'emojis', '[]'::jsonb,
          'a remote owner''s shortcode takes none of this instance''s emoji');
SELECT is(public.drive_owner_json('f4500000-0000-0000-0000-000000000001') -> 'is_local', 'false'::jsonb,
          'and is marked remote');
SELECT is(public.drive_owner_json('f4500000-0000-0000-0000-000000000002') -> 'emojis',
          '[{"name": "wave", "url": "https://remote.test/wave.png"}]'::jsonb,
          'a remote owner keeps the emoji its own instance sent');
SELECT is(public.drive_owner_json('22222222-0000-0000-0000-000000000002') -> 'emojis',
          '[{"name": "f450", "url": "https://here.test/f450.png"}]'::jsonb,
          'a local owner''s shortcode takes this instance''s emoji');
SELECT is(public.drive_owner_json('22222222-0000-0000-0000-000000000002') -> 'is_local', 'true'::jsonb,
          'and is marked local');

SELECT * FROM finish();
ROLLBACK;
