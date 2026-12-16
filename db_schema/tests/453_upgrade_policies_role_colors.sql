-- The 1.9.10 policies, created in transactions of their own (20261203100001 and the files after
-- it), and stored role colours read as hex (harmony_private.css_color_hex,
-- server_role_color_checked, 20261216100002_forum_post_commands_role_colors.sql).
--
-- Fixture server_1: alice owns it.
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(61);

GRANT USAGE ON SCHEMA tests TO service_role;

-- ---------------------------------------------------------------------------
-- Policies
-- ---------------------------------------------------------------------------
SELECT policies_are('public', 'forum_settings', ARRAY['forum_settings_select_member', 'forum_settings_service_role']);
SELECT policies_are('public', 'forum_tags', ARRAY['forum_tags_select_member', 'forum_tags_service_role']);
SELECT policies_are('public', 'thread_read_state', ARRAY['thread_read_state_select_own', 'thread_read_state_service_role']);
SELECT policies_are('public', 'forum_post_search', ARRAY['forum_post_search_service_role']);
SELECT policies_are('public', 'bot_post_starts', ARRAY['bot_post_starts_service_role']);
SELECT policies_are('public', 'presence_device_statuses', ARRAY['presence_device_statuses_service_role']);
SELECT policies_are('public', 'thread_idle_sweep', ARRAY['thread_idle_sweep_service_role']);
SELECT policies_are('public', 'bot_gateway_feeds', ARRAY['bot_gateway_feeds_service_role']);
SELECT policies_are('public', 'federation_deleted_thread_messages',
                    ARRAY['federation_deleted_thread_messages_service_role']);
SELECT policy_cmd_is('public', 'thread_read_state', 'thread_read_state_select_own', 'select',
                     'thread_read_state_select_own is for SELECT');
SELECT policy_roles_are('public', 'thread_read_state', 'thread_read_state_select_own', ARRAY['authenticated']);
SELECT is((SELECT roles FROM pg_policies WHERE tablename = 'forum_settings' AND policyname = 'forum_settings_select_member'),
          '{public}'::name[], 'forum_settings_select_member is for every role');

SELECT policy_cmd_is('public', 'threads', 'threads_update_authorized', 'update', 'threads_update_authorized is for UPDATE');
SELECT policy_cmd_is('public', 'threads', 'threads_delete_authorized', 'delete', 'threads_delete_authorized is for DELETE');
SELECT policy_cmd_is('public', 'messages', 'messages_insert_member', 'insert', 'messages_insert_member is for INSERT');
SELECT is((SELECT roles FROM pg_policies WHERE tablename = 'messages' AND policyname = 'messages_insert_member'),
          '{public}'::name[], 'messages_insert_member is for every role');
SELECT ok((SELECT qual LIKE '%MANAGE_THREADS%' AND qual NOT LIKE '%MANAGE_CHANNELS%'
                  AND with_check = qual
             FROM pg_policies WHERE tablename = 'threads' AND policyname = 'threads_update_authorized'),
          'threads_update_authorized asks MANAGE_THREADS in USING and WITH CHECK');
SELECT ok((SELECT qual LIKE '%thread_holds_only%' AND qual LIKE '%MANAGE_THREADS%'
             FROM pg_policies WHERE tablename = 'threads' AND policyname = 'threads_delete_authorized'),
          'threads_delete_authorized holds the creator rule');
SELECT ok((SELECT with_check LIKE '%thread_send_permission%'
             FROM pg_policies WHERE tablename = 'messages' AND policyname = 'messages_insert_member'),
          'messages_insert_member asks thread_send_permission');

-- ---------------------------------------------------------------------------
-- css_color_hex
-- ---------------------------------------------------------------------------
SELECT is(harmony_private.css_color_hex('#f00'), '#f00', '#rgb returns as given');
SELECT is(harmony_private.css_color_hex('#AbCdEf'), '#AbCdEf', '#rrggbb returns as given');
SELECT is(harmony_private.css_color_hex('#ff000080'), '#ff000080', '#rrggbbaa returns as given');
SELECT is(harmony_private.css_color_hex('#f008'), '#ff000088', '#rgba expands');
SELECT is(harmony_private.css_color_hex(' #FF0000 '), '#ff0000', 'padded hex is trimmed');
SELECT is(harmony_private.css_color_hex('ff0000'), '#ff0000', 'six digits without #');
SELECT is(harmony_private.css_color_hex(' F00 '), '#f00', 'three digits without #, trimmed');
SELECT is(harmony_private.css_color_hex('abcdef12'), '#abcdef12', 'eight digits with a letter');
SELECT is(harmony_private.css_color_hex('123456'), '#123456', 'six decimal digits read as hex');
SELECT is(harmony_private.css_color_hex('16711680'), '#ff0000', 'a decimal integer is 0xRRGGBB');
SELECT is(harmony_private.css_color_hex('3447003'), '#3498db', 'Discord blue');
SELECT is(harmony_private.css_color_hex('0'), NULL, '0 is no colour');
SELECT is(harmony_private.css_color_hex('16777216'), NULL, 'past 0xFFFFFF is no colour');
SELECT is(harmony_private.css_color_hex('red'), '#ff0000', 'red');
SELECT is(harmony_private.css_color_hex(' Gold'), '#ffd700', 'named colours ignore case and space');
SELECT is(harmony_private.css_color_hex('rebeccapurple'), '#663399', 'rebeccapurple');
SELECT is(harmony_private.css_color_hex('lightgoldenrodyellow'), '#fafad2', 'lightgoldenrodyellow');
SELECT is(harmony_private.css_color_hex('grey') || harmony_private.css_color_hex('gray'), '#808080#808080', 'grey and gray');
SELECT is(harmony_private.css_color_hex('transparent'), NULL, 'transparent is no colour');
SELECT is(harmony_private.css_color_hex('currentColor'), NULL, 'currentcolor is no colour');
SELECT is(harmony_private.css_color_hex('url(https://evil.test/p)'), NULL, 'url() is no colour');
SELECT is(harmony_private.css_color_hex('var(--brand)'), NULL, 'var() is no colour');
SELECT is(harmony_private.css_color_hex('rgb(255,0,0)'), '#ff0000', 'rgb() comma syntax');
SELECT is(harmony_private.css_color_hex('RGB(100%, 50%, 0%)'), '#ff8000', 'rgb() percentages');
SELECT is(harmony_private.css_color_hex('rgba(0, 0, 255, 0.5)'), '#0000ff80', 'rgba() alpha below 1');
SELECT is(harmony_private.css_color_hex('rgba(0, 0, 255, 1)'), '#0000ff', 'rgba() alpha 1');
SELECT is(harmony_private.css_color_hex('rgb(255 0 0 / 25%)'), '#ff000040', 'rgb() space syntax with alpha');
SELECT is(harmony_private.css_color_hex('rgb(300, -5, 0)'), '#ff0000', 'rgb() channels clamp');
SELECT is(harmony_private.css_color_hex('hsl(0,100%,50%)'), '#ff0000', 'hsl() comma syntax');
SELECT is(harmony_private.css_color_hex('hsl(120 100% 25%)'), '#008000', 'hsl() space syntax');
SELECT is(harmony_private.css_color_hex('hsla(240, 100%, 50%, 0.5)'), '#0000ff80', 'hsla()');
SELECT is(harmony_private.css_color_hex('hsl(0.5turn 100% 50%)'), '#00ffff', 'hue in turns');
SELECT is(harmony_private.css_color_hex('hsl(-120deg, 100%, 50%)'), '#0000ff', 'negative hue');
SELECT is(harmony_private.css_color_hex('rgb(255, 0)'), NULL, 'two channels are no colour');
SELECT is(harmony_private.css_color_hex('hsl(0, 100deg, 50%)'), NULL, 'a saturation in degrees is no colour');

-- ---------------------------------------------------------------------------
-- server_role_color_checked
-- ---------------------------------------------------------------------------
SELECT set_config('role', 'service_role', true) IS NOT NULL;
INSERT INTO public.server_roles (id, server_id, name, color, position, permissions) VALUES
  ('e4530000-0000-0000-0000-0000000000c1', '55555555-0000-0000-0000-000000000005', 'Named453', 'red', 2, 0),
  ('e4530000-0000-0000-0000-0000000000c2', '55555555-0000-0000-0000-000000000005', 'Int453', '16711680', 3, 0),
  ('e4530000-0000-0000-0000-0000000000c3', '55555555-0000-0000-0000-000000000005', 'Url453', 'url(x)', 4, 0);
UPDATE public.server_roles SET color = 'hsl(240, 100%, 50%)' WHERE id = 'e4530000-0000-0000-0000-0000000000c2';
SELECT tests.clear_authentication();

SELECT is((SELECT color FROM public.server_roles WHERE id = 'e4530000-0000-0000-0000-0000000000c1'), '#ff0000',
          'a service-role insert of red stores #ff0000');
SELECT is((SELECT color FROM public.server_roles WHERE id = 'e4530000-0000-0000-0000-0000000000c2'), '#0000ff',
          'a service-role update to hsl() stores hex');
SELECT is((SELECT color FROM public.server_roles WHERE id = 'e4530000-0000-0000-0000-0000000000c3'), NULL,
          'a service-role insert of url() stores NULL');

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT throws_ok($q$UPDATE public.server_roles SET color = 'blue' WHERE id = 'e4530000-0000-0000-0000-0000000000c1'$q$,
                 '22023', 'a role colour is #rgb, #rrggbb or #rrggbbaa', 'a client update to a named colour is refused');
SELECT lives_ok($q$UPDATE public.server_roles SET color = '#00FF00' WHERE id = 'e4530000-0000-0000-0000-0000000000c1'$q$,
                'a client stores hex');
SELECT tests.clear_authentication();

SELECT ok(NOT has_function_privilege('authenticated', 'harmony_private.css_color_hex(text)', 'EXECUTE')
          AND NOT has_function_privilege('anon', 'harmony_private.css_color_hex(text)', 'EXECUTE')
          AND has_function_privilege('service_role', 'harmony_private.css_color_hex(text)', 'EXECUTE'),
          'css_color_hex: service_role executes it, clients do not');
SELECT is((SELECT provolatile FROM pg_proc WHERE oid = 'harmony_private.css_color_hex(text)'::regprocedure), 'i',
          'css_color_hex is immutable');

SELECT * FROM finish();
ROLLBACK;
