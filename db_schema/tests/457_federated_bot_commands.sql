-- 20261220100001_federated_bot_commands.sql: commands and invocations for a member of another
-- instance on the host, the revision and the job queued for such a member's interaction, and on the
-- member's instance remote_bot_interactions, its push, get_my_bot_interactions and the purge.
--
-- Server S (alice owns it): bob a local member, rita a member of remote.test, mallory not a member.
-- Bot weather, installed and online, has /weather with a USER option. SC: a copy of a server of
-- remote.test (is_local_server false), bob a member.
-- queue_federation_job is replaced for the transaction with a recorder into tests.fed_jobs457.
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(26);

GRANT USAGE ON SCHEMA tests TO service_role;
CREATE TEMP TABLE out457 (k text PRIMARY KEY, v jsonb) ON COMMIT DROP;
GRANT ALL ON out457 TO PUBLIC;

CREATE TABLE tests.fed_jobs457 (seq bigserial, name text, data jsonb);
GRANT ALL ON tests.fed_jobs457, tests.fed_jobs457_seq_seq TO PUBLIC;
CREATE OR REPLACE FUNCTION public.queue_federation_job(
    p_job_name text, p_job_data jsonb, p_priority integer DEFAULT 5,
    p_retry_limit integer DEFAULT 5, p_expire_in_seconds integer DEFAULT 3600)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp
AS $fn$
BEGIN
  INSERT INTO tests.fed_jobs457 (name, data) VALUES (p_job_name, p_job_data);
  RETURN gen_random_uuid();
END;
$fn$;

-- Fixture -----------------------------------------------------------------------------------
INSERT INTO public.profiles (id, username, display_name, is_local, domain, federated_id) VALUES
  ('f4571000-0000-0000-0000-000000000001', 'rita', 'Rita', false, 'remote.test', 'https://remote.test/users/rita');
INSERT INTO public.servers (id, name, owner) VALUES
  ('f4572000-0000-0000-0000-000000000001', 'Hosted', '11111111-0000-0000-0000-000000000001');
INSERT INTO public.servers (id, name, owner, is_local_server, ap_id) VALUES
  ('f4572000-0000-0000-0000-000000000002', 'Copy', '11111111-0000-0000-0000-000000000001', false,
   'https://remote.test/servers/f4572000-0000-0000-0000-000000000002');
INSERT INTO public.user_servers (user_id, server_id, status, member_instance) VALUES
  ('22222222-0000-0000-0000-000000000002', 'f4572000-0000-0000-0000-000000000001', 'accepted', NULL),
  ('f4571000-0000-0000-0000-000000000001', 'f4572000-0000-0000-0000-000000000001', 'accepted', 'remote.test'),
  ('22222222-0000-0000-0000-000000000002', 'f4572000-0000-0000-0000-000000000002', 'accepted', NULL)
ON CONFLICT (user_id, server_id) DO NOTHING;
INSERT INTO public.channels (id, server_id, name, type) VALUES
  ('f4573000-0000-0000-0000-000000000001', 'f4572000-0000-0000-0000-000000000001', 'gen', 0),
  ('f4573000-0000-0000-0000-000000000002', 'f4572000-0000-0000-0000-000000000002', 'copied', 0);
INSERT INTO public.bots (id, username, display_name, avatar_url, owner_id, is_active) VALUES
  ('f4577000-0000-0000-0000-000000000001', 'weather457', 'Weather', 'https://cdn.test/w.png',
   '11111111-0000-0000-0000-000000000001', true);
INSERT INTO public.bot_server_permissions (bot_id, server_id, installed_by, is_active, send_messages) VALUES
  ('f4577000-0000-0000-0000-000000000001', 'f4572000-0000-0000-0000-000000000001', '11111111-0000-0000-0000-000000000001', true, true);
INSERT INTO public.bot_presence (bot_id, status, last_heartbeat_at) VALUES
  ('f4577000-0000-0000-0000-000000000001', 'online', now());
SELECT public.bot_commands_replace('f4577000-0000-0000-0000-000000000001', $j$[
  {"name": "weather", "description": "Forecast", "options": [{"type": 6, "name": "who", "description": "Who"}]}]$j$::jsonb);

CREATE FUNCTION pg_temp.svc() RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
  PERFORM tests.clear_authentication();
  PERFORM set_config('role', 'service_role', true);
END $fn$;
CREATE FUNCTION pg_temp.cmd() RETURNS uuid LANGUAGE sql SECURITY DEFINER AS $fn$
  SELECT id FROM public.bot_commands WHERE bot_id = 'f4577000-0000-0000-0000-000000000001' AND name = 'weather';
$fn$;
CREATE FUNCTION pg_temp.row457(p_id uuid) RETURNS jsonb LANGUAGE sql SECURITY DEFINER AS $fn$
  SELECT to_jsonb(bi) FROM public.bot_interactions bi WHERE bi.id = p_id;
$fn$;
CREATE FUNCTION pg_temp.pushed457(p_topic text, p_id text, p_bot text) RETURNS boolean LANGUAGE sql SECURITY DEFINER AS $fn$
  SELECT EXISTS (SELECT 1 FROM realtime.messages m
                  WHERE m.topic = p_topic AND m.event = 'user_event'
                    AND m.payload ->> 'type' = 'bot_interaction:update'
                    AND m.payload ->> 'id' = p_id
                    AND m.payload #>> '{bot,username}' = p_bot);
$fn$;
CREATE FUNCTION pg_temp.event457(p_id uuid) RETURNS jsonb LANGUAGE sql SECURITY DEFINER AS $fn$
  SELECT public.bot_interaction_event(bi) FROM public.bot_interactions bi WHERE bi.id = p_id;
$fn$;
CREATE FUNCTION pg_temp.iid(p_k text) RETURNS uuid LANGUAGE sql AS $fn$
  SELECT (v ->> 'id')::uuid FROM out457 WHERE k = p_k;
$fn$;
GRANT EXECUTE ON FUNCTION pg_temp.svc(), pg_temp.cmd(), pg_temp.row457(uuid), pg_temp.event457(uuid), pg_temp.pushed457(text, text, text), pg_temp.iid(text) TO PUBLIC;

-- Host: commands and invocations for a profile ------------------------------------------------
SELECT has_function('public', 'get_channel_bot_commands_as', ARRAY['uuid', 'uuid', 'uuid'], 'get_channel_bot_commands_as exists');
SELECT has_function('public', 'invoke_bot_command_as', ARRAY['uuid', 'uuid', 'uuid', 'uuid', 'text[]', 'jsonb'], 'invoke_bot_command_as exists');
SELECT ok(NOT has_function_privilege('authenticated', 'public.get_channel_bot_commands_as(uuid, uuid, uuid)', 'EXECUTE')
          AND NOT has_function_privilege('authenticated', 'public.invoke_bot_command_as(uuid, uuid, uuid, uuid, text[], jsonb)', 'EXECUTE')
          AND NOT has_function_privilege('anon', 'public.invoke_bot_command_as(uuid, uuid, uuid, uuid, text[], jsonb)', 'EXECUTE'),
          'a client may not act as another profile');

SELECT pg_temp.svc();
SELECT is(ARRAY(SELECT (e #>> '{bot,username}') || '/' || (e ->> 'name')
                  FROM jsonb_array_elements(public.get_channel_bot_commands_as('f4571000-0000-0000-0000-000000000001',
                                                                             'f4573000-0000-0000-0000-000000000001', NULL)) e),
          ARRAY['weather457/weather'], 'a member of another instance is listed the commands of the channel');
SELECT is(public.get_channel_bot_commands_as('33333333-0000-0000-0000-000000000003', 'f4573000-0000-0000-0000-000000000001', NULL),
          '[]'::jsonb, 'a non-member is listed none');
SELECT throws_ok($q$SELECT public.invoke_bot_command_as('33333333-0000-0000-0000-000000000003', 'f4573000-0000-0000-0000-000000000001',
                                                         NULL, pg_temp.cmd(), '{}', '{}')$q$,
                 'P0001', 'BOT_COMMAND_FORBIDDEN', 'a non-member may not invoke');
SELECT throws_ok($q$SELECT public.invoke_bot_command_as('f4571000-0000-0000-0000-000000000001', 'f4573000-0000-0000-0000-000000000001',
                                                         NULL, pg_temp.cmd(), '{}', '{"who": "33333333-0000-0000-0000-000000000003"}')$q$,
                 'P0001', 'BOT_COMMAND_INVALID_OPTION:who', 'a USER option is checked against the members as for a local caller');

INSERT INTO out457 VALUES ('rita', public.invoke_bot_command_as('f4571000-0000-0000-0000-000000000001',
  'f4573000-0000-0000-0000-000000000001', NULL, pg_temp.cmd(), '{}', '{"who": "22222222-0000-0000-0000-000000000002"}'));
SELECT ok((SELECT v ? 'respond_in_ms' AND v ? 'expires_in_ms' FROM out457 WHERE k = 'rita'),
          'the invocation answers with its id and deadlines');
SELECT is(pg_temp.row457(pg_temp.iid('rita')) ->> 'user_id', 'f4571000-0000-0000-0000-000000000001',
          'the interaction is the member''s');
SELECT is(pg_temp.row457(pg_temp.iid('rita')) #>> '{data,options,0,value}', '22222222-0000-0000-0000-000000000002',
          'with the USER option as given');
SELECT is((pg_temp.event457(pg_temp.iid('rita')) -> 'user') - 'avatar_url',
          jsonb_build_object('id', 'f4571000-0000-0000-0000-000000000001', 'username', 'rita', 'display_name', 'Rita',
                             'bot', false, 'domain', 'remote.test', 'is_local', false),
          'the bot is told the invoker''s instance');

-- Bob's invocation through the session wrapper.
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
INSERT INTO out457 VALUES ('bob', public.invoke_bot_command('f4573000-0000-0000-0000-000000000001', NULL, pg_temp.cmd(), '{}', '{}'));
SELECT is(pg_temp.row457(pg_temp.iid('bob')) ->> 'user_id', '22222222-0000-0000-0000-000000000002',
          'invoke_bot_command is invoke_bot_command_as for the caller');
SELECT pg_temp.svc();

-- Revision and the job for a remote invoker --------------------------------------------------
DELETE FROM tests.fed_jobs457;
SELECT lives_ok($q$SELECT public.bot_interaction_ack('f4577000-0000-0000-0000-000000000001', pg_temp.iid('rita'), true, true)$q$,
                'the bot defers rita''s command privately');
SELECT is((pg_temp.row457(pg_temp.iid('rita')) ->> 'revision')::int, 1, 'each update bumps the revision');
SELECT is((SELECT array_agg(name || ' ' || (data ->> 'id')) FROM tests.fed_jobs457),
          ARRAY['bot-interaction-remote ' || pg_temp.iid('rita')], 'the change queues a job for rita''s instance');
DELETE FROM tests.fed_jobs457;
SELECT lives_ok($q$SELECT public.bot_interaction_ack('f4577000-0000-0000-0000-000000000001', pg_temp.iid('bob'), true, true)$q$,
                'the bot defers bob''s command privately');
SELECT is((SELECT count(*)::int FROM tests.fed_jobs457), 0, 'a local invoker''s change queues nothing');

-- Member's instance: remote_bot_interactions ------------------------------------------------
INSERT INTO public.remote_bot_interactions (id, host, server_id, channel_id, user_id, bot, command_name, respond_by, expires_at)
VALUES ('f4579000-0000-0000-0000-000000000001', 'remote.test', 'f4572000-0000-0000-0000-000000000002',
        'f4573000-0000-0000-0000-000000000002', '22222222-0000-0000-0000-000000000002',
        '{"id": "f4579900-0000-0000-0000-000000000001", "username": "dice", "display_name": "Dice", "avatar_url": null}',
        'roll', now() + interval '5 seconds', now() + interval '15 minutes');
SELECT throws_ok($q$INSERT INTO public.remote_bot_interactions (id, host, server_id, channel_id, user_id, bot, command_name, respond_by, expires_at)
                    VALUES (gen_random_uuid(), 'remote.test', 'f4572000-0000-0000-0000-000000000002', 'f4573000-0000-0000-0000-000000000002',
                            '22222222-0000-0000-0000-000000000002', '{"id": "x"}', 'roll', now(), now())$q$,
                 '23514', NULL, 'a bot without a username is refused');
SELECT ok(pg_temp.pushed457('user:22222222-0000-0000-0000-000000000002', 'f4579000-0000-0000-0000-000000000001', 'dice'),
          'the mirrored row is pushed to its invoker with the bot');

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is((SELECT count(*)::int FROM public.remote_bot_interactions), 1, 'the invoker reads its row');
SELECT is(ARRAY(SELECT e ->> 'command_name' || ' ' || COALESCE(e #>> '{bot,username}', '-')
                  FROM jsonb_array_elements(public.get_my_bot_interactions(
                         ARRAY[pg_temp.iid('bob'), 'f4579000-0000-0000-0000-000000000001'::uuid])) e),
          ARRAY['weather -', 'roll dice'], 'get_my_bot_interactions lists both, the remote one with its bot');
SELECT throws_ok($q$UPDATE public.remote_bot_interactions SET status = 'responded'$q$,
                 '42501', NULL, 'the invoker may not write it');
SELECT tests.authenticate_as('cccccccc-0000-0000-0000-000000000003');
SELECT is((SELECT count(*)::int FROM public.remote_bot_interactions), 0, 'another account reads nothing');
SELECT is(public.get_my_bot_interactions(ARRAY['f4579000-0000-0000-0000-000000000001'::uuid]), '[]'::jsonb,
          'nor through get_my_bot_interactions');

-- Purge ------------------------------------------------------------------------------------
SELECT pg_temp.svc();
UPDATE public.remote_bot_interactions SET expires_at = now() - interval '2 days'
 WHERE id = 'f4579000-0000-0000-0000-000000000001';
SELECT ok(public.purge_bot_interactions() >= 1, 'the purge counts the remote rows it removes');
SELECT is((SELECT count(*)::int FROM public.remote_bot_interactions WHERE id = 'f4579000-0000-0000-0000-000000000001'), 0,
          'a remote row a day past its expiry is removed');

SELECT * FROM finish();
ROLLBACK;
