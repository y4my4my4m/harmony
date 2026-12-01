-- 20261201400001_matrix_room_claims.sql: a room bound without proof keeps it from no other bridge; a
-- room linked by a code is its channel's alone.
--
--   erin     instance admin
--   alice    owner of server_1 (fixture) and s3
--   mallory  owner of s2
--   server_1 general (fixture), c2 text; s2 with c5; s3 with c6
--   mx       alice's custom Matrix bot in server_1, scoped install [general, c2]
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(23);

GRANT USAGE ON SCHEMA tests TO service_role;

INSERT INTO auth.users (id, instance_id, aud, role, email)
VALUES ('eeeeeeee-0000-0000-0000-000000000416', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'erin416@test.local');
INSERT INTO public.profiles (id, auth_user_id, username, display_name, is_local, is_admin)
VALUES ('f4160000-0000-0000-0000-0000000000e5', 'eeeeeeee-0000-0000-0000-000000000416', 'erin416', 'Erin', true, true);
INSERT INTO public.servers (id, name, owner) VALUES
  ('f4160000-0000-0000-0000-0000000000a2', 'Mallory Server', '33333333-0000-0000-0000-000000000003'),
  ('f4160000-0000-0000-0000-0000000000a3', 'Third Server', '11111111-0000-0000-0000-000000000001');
INSERT INTO public.channels (id, server_id, name, type) VALUES
  ('f4160000-0000-0000-0000-0000000000c2', '55555555-0000-0000-0000-000000000005', 'second', 0),
  ('f4160000-0000-0000-0000-0000000000c5', 'f4160000-0000-0000-0000-0000000000a2', 'elsewhere', 0),
  ('f4160000-0000-0000-0000-0000000000c6', 'f4160000-0000-0000-0000-0000000000a3', 'third-general', 0);
INSERT INTO public.bots (id, username, display_name, owner_id, bot_type, is_active) VALUES
  ('f4160000-0000-0000-0000-0000000000b1', 'mx416', 'Matrix 416', '11111111-0000-0000-0000-000000000001', 'bot', true);
INSERT INTO public.bot_server_permissions (bot_id, server_id, installed_by, allowed_channel_ids) VALUES
  ('f4160000-0000-0000-0000-0000000000b1', '55555555-0000-0000-0000-000000000005', '11111111-0000-0000-0000-000000000001',
   ARRAY['66666666-0000-0000-0000-000000000006', 'f4160000-0000-0000-0000-0000000000c2']::uuid[]);
UPDATE public.instance_config SET config_value = '"harmony.test"' WHERE config_key = 'domain';

-- 'channel room bound proof state error' of the pairs of a bot.
CREATE FUNCTION pg_temp.pairs(p_bot uuid) RETURNS text LANGUAGE sql AS $$
    SELECT COALESCE(string_agg(concat_ws(' ', c.name, COALESCE(bc.room_id, '-'), bc.room_bound::text, COALESCE(bc.room_proof, '-'),
                                         COALESCE(bc.state, '-'), COALESCE(bc.state_error, '-')), '; ' ORDER BY c.name), '')
      FROM public.bridge_channels bc JOIN public.channels c ON c.id = bc.channel_id WHERE bc.bot_id = p_bot
$$;

SELECT is((SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'bridge_channels_linked_room_key'),
  'CREATE UNIQUE INDEX bridge_channels_linked_room_key ON public.bridge_channels USING btree (room_id) WHERE (room_bound AND (room_proof IS NOT NULL))',
  'a room linked by a code has one channel');
SELECT is((SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'bridge_channels_channel_room_key'),
  'CREATE UNIQUE INDEX bridge_channels_channel_room_key ON public.bridge_channels USING btree (channel_id, room_id) WHERE room_bound',
  'a channel is bound to a room once, whatever the bridge');
SELECT hasnt_index('public', 'bridge_channels', 'bridge_channels_bound_room_key', 'a bound room is not one channel''s');

-- Mallory binds a room first, without proof. ------------------------------------------------
SELECT tests.authenticate_as('cccccccc-0000-0000-0000-000000000003');
SELECT public.matrix_bridge_create('f4160000-0000-0000-0000-0000000000a2', 'self') ->> 'id' AS bm \gset
SELECT public.matrix_bridge_pair(:'bm', 'f4160000-0000-0000-0000-0000000000c5', '!lobby:example.org') ->> 'bot_id' AS bm_bot \gset
SELECT tests.clear_authentication();
SET LOCAL role service_role;
SELECT public.matrix_bridge_bind_room(:'bm_bot', 'f4160000-0000-0000-0000-0000000000c5', '!lobby:example.org', 'ghost') IS NOT NULL AS bm1 \gset
RESET role;
SELECT is(pg_temp.pairs(:'bm_bot'), 'elsewhere !lobby:example.org true - - -', 'a self-run bridge binds a room it names');

-- Other bridges bind it too. ----------------------------------------------------------------
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT public.matrix_bridge_create('55555555-0000-0000-0000-000000000005', 'self') ->> 'id' AS ba \gset
SELECT public.configure_matrix_bridge('f4160000-0000-0000-0000-0000000000b1', '55555555-0000-0000-0000-000000000005',
         ARRAY['66666666-0000-0000-0000-000000000006', 'f4160000-0000-0000-0000-0000000000c2']::uuid[]) AS cfg \gset
SELECT tests.clear_authentication();
SET LOCAL role service_role;
SELECT is(public.matrix_bridge_bind_room(p_bot_id => 'f4160000-0000-0000-0000-0000000000b1', p_channel_id => 'f4160000-0000-0000-0000-0000000000c2',
            p_room_id => '!lobby:example.org', p_initial_sender_mode => 'relay') ->> 'room_id',
  '!lobby:example.org', 'a custom bot of another server binds it to its channel');
RESET role;
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT throws_ok(format($q$SELECT public.matrix_bridge_pair(%L, 'f4160000-0000-0000-0000-0000000000c2', '!lobby:example.org')$q$, :'ba'),
  '23505', 'The Matrix room is paired with another channel', 'a bridge pairs no channel with a room another bridge relays it to');
SELECT lives_ok(format($q$SELECT public.matrix_bridge_pair(%L, '66666666-0000-0000-0000-000000000006', '!lobby:example.org')$q$, :'ba'),
  'it pairs another channel with a room bound elsewhere without proof');
SELECT tests.clear_authentication();
SELECT bot_id AS ba_bot FROM public.matrix_bridges WHERE id = :'ba' \gset
SET LOCAL role service_role;
SELECT is(public.matrix_bridge_bind_room(:'ba_bot', '66666666-0000-0000-0000-000000000006', '!lobby:example.org', 'ghost') ->> 'room_id',
  '!lobby:example.org', 'and its bridge binds it');
SELECT throws_ok($q$SELECT public.matrix_bridge_bind_room('f4160000-0000-0000-0000-0000000000b1', '66666666-0000-0000-0000-000000000006',
                                                        '!lobby:example.org', 'relay')$q$,
  '23505', 'The Matrix room is bound to another channel', 'one bridge binds a room to one of its channels');
SELECT throws_ok($q$SELECT public.matrix_bridge_bind_room('f4160000-0000-0000-0000-0000000000b1', 'f4160000-0000-0000-0000-0000000000c2',
                                                        '!other:example.org', 'relay')$q$,
  '22023', 'Remove the binding before assigning another Matrix room', 'a bound pair still takes no other room');
RESET role;
SELECT is(pg_temp.pairs(:'bm_bot'), 'elsewhere !lobby:example.org true - - -', 'the first bridge keeps the room');
SELECT is((SELECT count(*)::int FROM public.bridge_channels WHERE room_id = '!lobby:example.org' AND room_bound), 3, 'three bridges bind it');
SELECT throws_ok($q$UPDATE public.bridge_channels SET room_proof = 'code' WHERE room_id = '!lobby:example.org' AND room_bound$q$,
  '23505', NULL, 'the database holds one linked channel per room');

-- A code posted in the room gives it to one channel. ----------------------------------------
SELECT tests.authenticate_as('eeeeeeee-0000-0000-0000-000000000416');
SELECT public.matrix_bridge_instance_set('account', 'http://synapse:8008', 'syt_operator-1', '', NULL, '') IS NOT NULL AS set1 \gset
SELECT tests.clear_authentication();
UPDATE public.instance_config SET config_value = 'true' WHERE config_key = 'matrix_bridge_instance_enabled';
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT public.matrix_bridge_create('f4160000-0000-0000-0000-0000000000a3', 'instance') ->> 'id' AS bi \gset
SELECT public.matrix_bridge_room_code(:'bi', 'f4160000-0000-0000-0000-0000000000c6') ->> 'code' AS code1 \gset
SELECT tests.clear_authentication();
SET LOCAL role service_role;
SELECT is(public.matrix_bridge_link_room(:'code1', '!lobby:example.org', '@admin:example.org') ->> 'channel_name', 'third-general',
  'a code links a room several bridges bind');
RESET role;
SELECT bot_id AS bi_bot FROM public.matrix_bridges WHERE id = :'bi' \gset
SELECT is(pg_temp.pairs(:'bi_bot'), 'third-general !lobby:example.org true code - -', 'the linked channel has it, with its proof');
SELECT is(pg_temp.pairs(:'bm_bot'), 'elsewhere !lobby:example.org false - error room_in_use', 'the first bridge loses it');
SELECT is(pg_temp.pairs(:'ba_bot'), 'general !lobby:example.org false - error room_in_use', 'so does the second');
SELECT is(pg_temp.pairs('f4160000-0000-0000-0000-0000000000b1'), 'general - true - - -; second !lobby:example.org false - error room_in_use',
  'and the custom bot');
SET LOCAL role service_role;
SELECT throws_ok(format($q$SELECT public.matrix_bridge_bind_room(%L, 'f4160000-0000-0000-0000-0000000000c5', '!lobby:example.org', 'ghost')$q$, :'bm_bot'),
  '23505', 'The Matrix room is bound to another channel', 'no bridge binds a linked room');
RESET role;
SELECT tests.authenticate_as('cccccccc-0000-0000-0000-000000000003');
SELECT throws_ok(format($q$SELECT public.matrix_bridge_pair(%L, 'f4160000-0000-0000-0000-0000000000c5', '!lobby:example.org', 'to_matrix')$q$, :'bm'),
  '23505', NULL, 'nor pairs it');

-- The room is anyone's again once the link is gone. -----------------------------------------
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT public.matrix_bridge_unpair(:'bi', 'f4160000-0000-0000-0000-0000000000c6') IS NOT NULL AS u1 \gset
SELECT tests.clear_authentication();
SET LOCAL role service_role;
SELECT is(public.matrix_bridge_bind_room(:'bm_bot', 'f4160000-0000-0000-0000-0000000000c5', '!lobby:example.org', 'ghost') ->> 'room_id',
  '!lobby:example.org', 'a bridge that lost the room binds it once the link is removed');
SELECT is(public.matrix_bridge_bind_room(:'ba_bot', '66666666-0000-0000-0000-000000000006', '!lobby:example.org', 'ghost') ->> 'room_id',
  '!lobby:example.org', 'and so does another');
RESET role;
DELETE FROM public.bridge_channels WHERE bot_id = 'f4160000-0000-0000-0000-0000000000b1' AND channel_id = 'f4160000-0000-0000-0000-0000000000c2';
SET LOCAL role service_role;
SELECT throws_ok($q$SELECT public.matrix_bridge_bind_room('f4160000-0000-0000-0000-0000000000b1', '66666666-0000-0000-0000-000000000006',
                                                        '!lobby:example.org', 'relay')$q$,
  '23505', 'Another bridge relays the channel to this Matrix room', 'a bridge binds no channel to a room another bridge relays it to');
RESET role;

SELECT * FROM finish();
ROLLBACK;
