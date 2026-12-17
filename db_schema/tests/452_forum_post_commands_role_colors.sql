-- 20261216100002_forum_post_commands_role_colors.sql: bot commands in a forum's posts
-- (bot_command_caller_state, get_channel_bot_commands, invoke_bot_command) and the hex guard on
-- server_roles.color (server_role_color_checked).
--
-- Fixture server_1: alice owns it, bob is a member. Added: forum f1 with bob's post p1; a thread t1
-- of #general; bot Ping452 (online, installed on server_1) with the slash command /ping.
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(22);

GRANT USAGE ON SCHEMA tests TO service_role;
CREATE TEMP TABLE t452 (k text PRIMARY KEY, v uuid);
GRANT ALL ON t452 TO authenticated, service_role;
CREATE FUNCTION pg_temp.v(p_key text) RETURNS uuid LANGUAGE sql STABLE AS $fn$
  SELECT v FROM t452 WHERE k = p_key
$fn$;
-- Names of the commands get_channel_bot_commands lists, as the caller.
CREATE FUNCTION pg_temp.listed(p_channel uuid, p_thread uuid) RETURNS text[] LANGUAGE sql AS $fn$
  SELECT COALESCE(array_agg(e ->> 'name' ORDER BY e ->> 'name'), '{}')
    FROM jsonb_array_elements(public.get_channel_bot_commands(p_channel, p_thread)) e
$fn$;
CREATE FUNCTION pg_temp.state(p_channel uuid, p_thread uuid) RETURNS text LANGUAGE sql AS $fn$
  SELECT COALESCE(s.o_error, 'ok')
    FROM public.bot_command_caller_state('22222222-0000-0000-0000-000000000002', p_channel, p_thread) s
$fn$;
GRANT EXECUTE ON FUNCTION pg_temp.v(text), pg_temp.listed(uuid, uuid) TO authenticated, service_role;

UPDATE public.server_automod_settings SET enabled = false WHERE server_id = '55555555-0000-0000-0000-000000000005';

INSERT INTO public.channels (id, server_id, name, type) VALUES
  ('e4520000-0000-0000-0000-0000000000f1', '55555555-0000-0000-0000-000000000005', 'help452', 15);
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by) VALUES
  ('e4520000-0000-0000-0000-0000000000a1', '66666666-0000-0000-0000-000000000006',
   '88888888-0000-0000-0000-000000000008', 'General thread', '11111111-0000-0000-0000-000000000001');

INSERT INTO public.bots (id, username, display_name, owner_id, is_active) VALUES
  ('e4520000-0000-0000-0000-0000000000b1', 'ping452', 'Ping452', '11111111-0000-0000-0000-000000000001', true);
INSERT INTO public.bot_server_permissions (bot_id, server_id, installed_by, is_active, send_messages) VALUES
  ('e4520000-0000-0000-0000-0000000000b1', '55555555-0000-0000-0000-000000000005',
   '11111111-0000-0000-0000-000000000001', true, true);
INSERT INTO public.bot_presence (bot_id, status, last_heartbeat_at) VALUES
  ('e4520000-0000-0000-0000-0000000000b1', 'online', now());
SELECT set_config('role', 'service_role', true) IS NOT NULL;
SELECT public.bot_commands_replace('e4520000-0000-0000-0000-0000000000b1',
       '[{"name": "ping", "description": "Answers pong"}]'::jsonb) IS NOT NULL;
SELECT tests.clear_authentication();

INSERT INTO t452
SELECT 'ping', id FROM public.bot_commands WHERE bot_id = 'e4520000-0000-0000-0000-0000000000b1' AND name = 'ping';

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
INSERT INTO t452
SELECT 'p1', (public.create_forum_post('e4520000-0000-0000-0000-0000000000f1', 'Bob asks', '{}',
              '{"content": [{"type": "text", "text": "How?"}]}'::jsonb) ->> 'thread_id')::uuid;
SELECT tests.clear_authentication();

-- ---------------------------------------------------------------------------
-- Bot commands in forum posts
-- ---------------------------------------------------------------------------
SELECT is(pg_temp.state('e4520000-0000-0000-0000-0000000000f1', pg_temp.v('p1')), 'ok',
          'a member stands in a forum post');
SELECT is(pg_temp.state('e4520000-0000-0000-0000-0000000000f1', NULL), 'BOT_COMMAND_UNAVAILABLE',
          'the forum itself takes no command');
SELECT is(pg_temp.state('e4520000-0000-0000-0000-0000000000f1', 'e4520000-0000-0000-0000-0000000000a1'),
          'BOT_COMMAND_UNAVAILABLE', 'a thread of another channel is no post of the forum');
SELECT is(pg_temp.state('66666666-0000-0000-0000-000000000006', NULL), 'ok', 'a text channel stands as before');
SELECT is(pg_temp.state('66666666-0000-0000-0000-000000000006', 'e4520000-0000-0000-0000-0000000000a1'), 'ok',
          'a text channel''s thread stands as before');

UPDATE public.threads SET locked = true WHERE id = pg_temp.v('p1');
SELECT is(pg_temp.state('e4520000-0000-0000-0000-0000000000f1', pg_temp.v('p1')), 'BOT_COMMAND_THREAD_LOCKED',
          'a locked post refuses as a locked thread does');
UPDATE public.threads SET locked = false WHERE id = pg_temp.v('p1');

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(pg_temp.listed('e4520000-0000-0000-0000-0000000000f1', pg_temp.v('p1')), ARRAY['ping'],
          'get_channel_bot_commands lists the bot''s command in a post');
SELECT is(pg_temp.listed('e4520000-0000-0000-0000-0000000000f1', NULL), '{}'::text[],
          'get_channel_bot_commands lists nothing for the forum itself');
SELECT is(pg_temp.listed('66666666-0000-0000-0000-000000000006', NULL), ARRAY['ping'],
          'get_channel_bot_commands lists the command in a text channel');
INSERT INTO t452
SELECT 'i1', (public.invoke_bot_command('e4520000-0000-0000-0000-0000000000f1', pg_temp.v('p1'),
              pg_temp.v('ping'),
              '{}', '{}') ->> 'id')::uuid;
SELECT throws_ok($q$SELECT public.invoke_bot_command('e4520000-0000-0000-0000-0000000000f1', NULL,
                   pg_temp.v('ping'),
                   '{}', '{}')$q$,
                 'P0001', 'BOT_COMMAND_UNAVAILABLE', 'invoke_bot_command refuses the forum itself');
SELECT tests.clear_authentication();

SELECT is((SELECT jsonb_build_object('channel', channel_id, 'thread', thread_id, 'user', user_id)
             FROM public.bot_interactions WHERE id = pg_temp.v('i1')),
          jsonb_build_object('channel', 'e4520000-0000-0000-0000-0000000000f1'::uuid, 'thread', pg_temp.v('p1'),
                             'user', '22222222-0000-0000-0000-000000000002'::uuid),
          'the interaction names the forum and the post');
SELECT is((public.bot_interaction_event(bi) ->> 'thread_id')::uuid, pg_temp.v('p1'),
          'INTERACTION_CREATE carries the post as thread_id')
  FROM public.bot_interactions bi WHERE bi.id = pg_temp.v('i1');

-- ---------------------------------------------------------------------------
-- server_roles.color
-- ---------------------------------------------------------------------------
INSERT INTO public.server_roles (id, server_id, name, color, position, permissions) VALUES
  ('e4520000-0000-0000-0000-0000000000c1', '55555555-0000-0000-0000-000000000005', 'Hex452', '#336699', 2, 0);
ALTER TABLE public.server_roles DISABLE TRIGGER a_server_roles_color_checked;
INSERT INTO public.server_roles (id, server_id, name, color, position, permissions) VALUES
  ('e4520000-0000-0000-0000-0000000000c2', '55555555-0000-0000-0000-000000000005', 'Old452', 'url(https://evil.test/p)', 3, 0);
ALTER TABLE public.server_roles ENABLE TRIGGER a_server_roles_color_checked;

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT throws_ok($q$UPDATE public.server_roles SET color = 'url(https://evil.test/p)'
                    WHERE id = 'e4520000-0000-0000-0000-0000000000c1'$q$,
                 '22023', 'a role colour is #rgb, #rrggbb or #rrggbbaa', 'a client update to url() is refused');
SELECT throws_ok($q$INSERT INTO public.server_roles (server_id, name, color, position, permissions)
                    VALUES ('55555555-0000-0000-0000-000000000005', 'Bad452', 'red', 4, 0)$q$,
                 '22023', 'a role colour is #rgb, #rrggbb or #rrggbbaa', 'a client insert of a name is refused');
SELECT lives_ok($q$UPDATE public.server_roles SET color = '#abc' WHERE id = 'e4520000-0000-0000-0000-0000000000c1'$q$,
                'a client stores #rgb');
SELECT lives_ok($q$UPDATE public.server_roles SET color = '#A1B2C3D4' WHERE id = 'e4520000-0000-0000-0000-0000000000c1'$q$,
                'a client stores #rrggbbaa');
SELECT lives_ok($q$UPDATE public.server_roles SET color = NULL WHERE id = 'e4520000-0000-0000-0000-0000000000c1'$q$,
                'a client clears the colour');
SELECT lives_ok($q$UPDATE public.server_roles SET name = 'Old452 renamed' WHERE id = 'e4520000-0000-0000-0000-0000000000c2'$q$,
                'an update of another column passes a stored non-hex colour');
SELECT lives_ok($q$UPDATE public.server_roles SET color = 'url(https://evil.test/p)', hoist = true
                    WHERE id = 'e4520000-0000-0000-0000-0000000000c2'$q$,
                'an update naming the stored colour unchanged passes');
SELECT tests.clear_authentication();

SELECT is((SELECT color FROM public.server_roles WHERE id = 'e4520000-0000-0000-0000-0000000000c2'),
          'url(https://evil.test/p)', 'the stored colour stays as it was');

SELECT set_config('role', 'service_role', true) IS NOT NULL;
INSERT INTO public.server_roles (id, server_id, name, color, position, permissions) VALUES
  ('e4520000-0000-0000-0000-0000000000c3', '55555555-0000-0000-0000-000000000005', 'Synced452', 'url(https://evil.test/q)', 5, 0);
UPDATE public.server_roles SET color = 'image-set("https://evil.test/r" 1x)'
 WHERE id = 'e4520000-0000-0000-0000-0000000000c1';
SELECT tests.clear_authentication();
SELECT is((SELECT color FROM public.server_roles WHERE id = 'e4520000-0000-0000-0000-0000000000c3'), NULL,
          'a service-role insert of a non-hex colour stores NULL');
SELECT is((SELECT color FROM public.server_roles WHERE id = 'e4520000-0000-0000-0000-0000000000c1'), NULL,
          'a service-role update to a non-hex colour stores NULL');

SELECT * FROM finish();
ROLLBACK;
