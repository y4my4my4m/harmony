-- 20261221100001_server_voice_occupancy.sql: voice_channel_occupancy kept by participant rows, the
-- voice:occupancy push on a channel going empty to occupied and back, its audience, and
-- get_voice_occupancy.
--
-- Server V (alice owns it): bob a member, mallory not. lounge is open; crew denies View Channel to
-- @everyone, so bob cannot see it and alice, the owner, can. CP: a copy of a remote server, bob a
-- member; its rows are the host's callers (is_federated).
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(24);

INSERT INTO public.servers (id, name, owner) VALUES
  ('f4582000-0000-0000-0000-000000000001', 'Voice458', '11111111-0000-0000-0000-000000000001');
INSERT INTO public.servers (id, name, owner, is_local_server, ap_id) VALUES
  ('f4582000-0000-0000-0000-000000000002', 'Copy458', '11111111-0000-0000-0000-000000000001', false,
   'https://remote.test/servers/f4582000-0000-0000-0000-000000000002');
INSERT INTO public.user_servers (user_id, server_id, status) VALUES
  ('11111111-0000-0000-0000-000000000001', 'f4582000-0000-0000-0000-000000000001', 'accepted'),
  ('22222222-0000-0000-0000-000000000002', 'f4582000-0000-0000-0000-000000000001', 'accepted'),
  ('22222222-0000-0000-0000-000000000002', 'f4582000-0000-0000-0000-000000000002', 'accepted')
ON CONFLICT (user_id, server_id) DO NOTHING;
INSERT INTO public.channels (id, server_id, name, type) VALUES
  ('f4583000-0000-0000-0000-000000000001', 'f4582000-0000-0000-0000-000000000001', 'lounge', 1),
  ('f4583000-0000-0000-0000-000000000002', 'f4582000-0000-0000-0000-000000000001', 'crew', 1),
  ('f4583000-0000-0000-0000-000000000003', 'f4582000-0000-0000-0000-000000000001', 'spare', 1),
  ('f4583000-0000-0000-0000-000000000004', 'f4582000-0000-0000-0000-000000000002', 'remote', 1);
INSERT INTO public.channel_permission_overrides (channel_id, target_type, role_id, user_id, allow_permissions, deny_permissions)
SELECT 'f4583000-0000-0000-0000-000000000002', 'role', r.id, NULL, 0, 2
  FROM public.server_roles r
 WHERE r.server_id = 'f4582000-0000-0000-0000-000000000001' AND r.is_default;

CREATE FUNCTION pg_temp.occ(p_channel uuid) RETURNS integer LANGUAGE sql SECURITY DEFINER AS $fn$
  SELECT participants FROM public.voice_channel_occupancy WHERE channel_id = p_channel;
$fn$;
-- voice:occupancy pushes for a channel, as "<profile>:<active>" sorted.
CREATE FUNCTION pg_temp.pushes(p_channel text) RETURNS text[] LANGUAGE sql SECURITY DEFINER AS $fn$
  SELECT coalesce(array_agg(substr(m.topic, 6) || ':' || (m.payload ->> 'active') ORDER BY m.topic, m.payload ->> 'active'), '{}')
    FROM realtime.messages m
   WHERE m.event = 'user_event'
     AND m.payload ->> 'type' = 'voice:occupancy'
     AND m.payload ->> 'channel_id' = p_channel;
$fn$;
CREATE FUNCTION pg_temp.clear() RETURNS void LANGUAGE sql SECURITY DEFINER AS $fn$
  DELETE FROM realtime.messages WHERE payload ->> 'type' = 'voice:occupancy';
$fn$;
CREATE FUNCTION pg_temp.join458(p_channel uuid, p_user uuid, p_federated boolean DEFAULT false) RETURNS void
LANGUAGE sql SECURITY DEFINER AS $fn$
  INSERT INTO public.voice_channel_participants (channel_id, user_id, server_id, is_federated)
  SELECT p_channel, p_user, c.server_id, p_federated FROM public.channels c WHERE c.id = p_channel;
$fn$;
CREATE FUNCTION pg_temp.leave458(p_channel uuid, p_user uuid) RETURNS void LANGUAGE sql SECURITY DEFINER AS $fn$
  DELETE FROM public.voice_channel_participants WHERE channel_id = p_channel AND user_id = p_user;
$fn$;
GRANT EXECUTE ON FUNCTION pg_temp.occ(uuid), pg_temp.pushes(text), pg_temp.clear() TO PUBLIC;

-- Occupancy and the push of an open channel ---------------------------------------------------
SELECT pg_temp.clear();
SELECT pg_temp.join458('f4583000-0000-0000-0000-000000000001', '22222222-0000-0000-0000-000000000002');
SELECT is(pg_temp.occ('f4583000-0000-0000-0000-000000000001'), 1, 'a first participant opens the channel at 1');
SELECT is(pg_temp.pushes('f4583000-0000-0000-0000-000000000001'),
          ARRAY['11111111-0000-0000-0000-000000000001:true', '22222222-0000-0000-0000-000000000002:true'],
          'an open channel going occupied is pushed to every accepted member, not to others');

SELECT pg_temp.clear();
SELECT pg_temp.join458('f4583000-0000-0000-0000-000000000001', '11111111-0000-0000-0000-000000000001');
SELECT is(pg_temp.occ('f4583000-0000-0000-0000-000000000001'), 2, 'a second participant counts');
SELECT is(pg_temp.pushes('f4583000-0000-0000-0000-000000000001'), '{}'::text[], 'joining an occupied channel pushes nothing');

SELECT pg_temp.leave458('f4583000-0000-0000-0000-000000000001', '22222222-0000-0000-0000-000000000002');
SELECT is(pg_temp.occ('f4583000-0000-0000-0000-000000000001'), 1, 'a leave counts down');
SELECT is(pg_temp.pushes('f4583000-0000-0000-0000-000000000001'), '{}'::text[], 'a leave from an occupied channel pushes nothing');

SELECT pg_temp.leave458('f4583000-0000-0000-0000-000000000001', '11111111-0000-0000-0000-000000000001');
SELECT is(pg_temp.occ('f4583000-0000-0000-0000-000000000001'), NULL, 'the last leave removes the row');
SELECT is(pg_temp.pushes('f4583000-0000-0000-0000-000000000001'),
          ARRAY['11111111-0000-0000-0000-000000000001:false', '22222222-0000-0000-0000-000000000002:false'],
          'the channel going empty is pushed to every accepted member');

-- A private channel ---------------------------------------------------------------------------
SELECT pg_temp.clear();
SELECT pg_temp.join458('f4583000-0000-0000-0000-000000000002', '11111111-0000-0000-0000-000000000001');
SELECT is(pg_temp.pushes('f4583000-0000-0000-0000-000000000002'),
          ARRAY['11111111-0000-0000-0000-000000000001:true'],
          'a private channel going occupied is pushed to its viewers only');

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is((SELECT count(*)::int FROM public.get_voice_occupancy() WHERE server_id = 'f4582000-0000-0000-0000-000000000001'), 0,
          'get_voice_occupancy hides a private channel from a member who cannot view it');
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT is((SELECT array_agg(channel_id::text) FROM public.get_voice_occupancy() WHERE server_id = 'f4582000-0000-0000-0000-000000000001'),
          ARRAY['f4583000-0000-0000-0000-000000000002'], 'get_voice_occupancy lists it to a viewer');
SELECT tests.clear_authentication();

-- A move between channels ---------------------------------------------------------------------
SELECT pg_temp.join458('f4583000-0000-0000-0000-000000000001', '22222222-0000-0000-0000-000000000002');
SELECT pg_temp.clear();
UPDATE public.voice_channel_participants
   SET channel_id = 'f4583000-0000-0000-0000-000000000003'
 WHERE channel_id = 'f4583000-0000-0000-0000-000000000001' AND user_id = '22222222-0000-0000-0000-000000000002';
SELECT is(pg_temp.occ('f4583000-0000-0000-0000-000000000001'), NULL, 'a move empties the channel left');
SELECT is(pg_temp.occ('f4583000-0000-0000-0000-000000000003'), 1, 'and fills the channel entered');
SELECT is(pg_temp.pushes('f4583000-0000-0000-0000-000000000001') || pg_temp.pushes('f4583000-0000-0000-0000-000000000003'),
          ARRAY['11111111-0000-0000-0000-000000000001:false', '22222222-0000-0000-0000-000000000002:false',
                '11111111-0000-0000-0000-000000000001:true', '22222222-0000-0000-0000-000000000002:true'],
          'a move pushes both transitions');

-- get_voice_occupancy --------------------------------------------------------------------------
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is((SELECT array_agg(channel_id::text) FROM public.get_voice_occupancy() WHERE server_id = 'f4582000-0000-0000-0000-000000000001'),
          ARRAY['f4583000-0000-0000-0000-000000000003'], 'get_voice_occupancy lists the occupied channels a member can view');
SELECT tests.authenticate_as('cccccccc-0000-0000-0000-000000000003');
SELECT is((SELECT count(*)::int FROM public.get_voice_occupancy()), 0, 'a non-member sees no activity');
SELECT tests.clear_authentication();

-- A copy: the host's callers --------------------------------------------------------------------
SELECT pg_temp.clear();
INSERT INTO public.profiles (id, username, display_name, is_local, domain, federated_id) VALUES
  ('f4581000-0000-0000-0000-000000000001', 'hostie', 'Hostie', false, 'remote.test', 'https://remote.test/users/hostie');
SELECT pg_temp.join458('f4583000-0000-0000-0000-000000000004', 'f4581000-0000-0000-0000-000000000001', true);
SELECT is(pg_temp.pushes('f4583000-0000-0000-0000-000000000004'),
          ARRAY['22222222-0000-0000-0000-000000000002:true'], 'a host''s caller on a copy is pushed to the copy''s members');
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is((SELECT count(*)::int FROM public.get_voice_occupancy() WHERE server_id = 'f4582000-0000-0000-0000-000000000002'), 1,
          'get_voice_occupancy lists the copy');
SELECT tests.clear_authentication();

-- A deleted channel -----------------------------------------------------------------------------
DELETE FROM public.channels WHERE id = 'f4583000-0000-0000-0000-000000000003';
SELECT is(pg_temp.occ('f4583000-0000-0000-0000-000000000003'), NULL, 'deleting a channel removes its occupancy');

-- The counts match the rows ---------------------------------------------------------------------
SELECT is((SELECT count(*)::int FROM (
             SELECT v.channel_id, count(*) AS n FROM public.voice_channel_participants v GROUP BY v.channel_id
           ) t FULL JOIN public.voice_channel_occupancy o ON o.channel_id = t.channel_id
           WHERE o.participants IS DISTINCT FROM t.n::int), 0,
          'every occupied channel has a row with its count, and no other row exists');

-- Privileges ------------------------------------------------------------------------------------
SELECT ok(NOT has_table_privilege('authenticated', 'public.voice_channel_occupancy', 'SELECT'),
          'clients cannot read voice_channel_occupancy');
SELECT ok(NOT has_function_privilege('authenticated', 'public.voice_occupancy_announce(uuid, uuid, boolean)', 'EXECUTE'),
          'clients cannot call voice_occupancy_announce');
SELECT ok(has_function_privilege('authenticated', 'public.get_voice_occupancy()', 'EXECUTE')
          AND NOT has_function_privilege('anon', 'public.get_voice_occupancy()', 'EXECUTE'),
          'get_voice_occupancy is for signed-in clients');
SELECT ok((SELECT tgenabled = 'O' FROM pg_trigger
            WHERE tgname = 'z_voice_channel_occupancy' AND tgrelid = 'public.voice_channel_participants'::regclass),
          'z_voice_channel_occupancy is enabled on voice_channel_participants');

SELECT * FROM finish();
ROLLBACK;
