-- 20261201200001_bridge_bot_owner_guard.sql: the owner of a managed bridge bot deletes it, changes
-- its type or state, and writes its tokens only through the bridge; setup codes still issue tokens,
-- deleting the bridge still retires the bot, and an ordinary bot is unchanged.
--
--   alice   owner of server_1 (fixture): sets up a Matrix and a Discord bridge there, owns both bots
--           and an ordinary bot
--   bob     accepted member of server_1 without MANAGE_SERVER
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(29);

CREATE TEMP TABLE out (k text PRIMARY KEY, v text) ON COMMIT DROP;
GRANT ALL ON out TO PUBLIC;

-- Setup as alice. ------------------------------------------------------------------------------
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
INSERT INTO out SELECT 'mx_bridge', public.matrix_bridge_create('55555555-0000-0000-0000-000000000005', 'self') ->> 'id';
INSERT INTO out SELECT 'dc_bridge', public.discord_bridge_create('55555555-0000-0000-0000-000000000005', 'self')::text;
INSERT INTO out SELECT 'plain', public.create_bot('plain410', 'Plain 410', NULL, 'bot', false) #>> '{bot,id}';
INSERT INTO out SELECT 'mx_code', public.matrix_bridge_setup_code((SELECT v::uuid FROM out WHERE k = 'mx_bridge')) ->> 'code';
INSERT INTO out SELECT 'dc_code', public.discord_bridge_setup_code((SELECT v::uuid FROM out WHERE k = 'dc_bridge'));
SELECT tests.clear_authentication();
INSERT INTO out SELECT 'mx_bot', bot_id::text FROM public.matrix_bridges WHERE id = (SELECT v::uuid FROM out WHERE k = 'mx_bridge');
INSERT INTO out SELECT 'dc_bot', bot_id::text FROM public.discord_bridges WHERE id = (SELECT v::uuid FROM out WHERE k = 'dc_bridge');

SELECT is((SELECT count(*)::int FROM public.bots
            WHERE id IN (SELECT v::uuid FROM out WHERE k IN ('mx_bot', 'dc_bot'))
              AND owner_id = '11111111-0000-0000-0000-000000000001'),
  2, 'both bridge bots are owned by the member who set the bridges up');
SELECT ok(public.bot_is_managed_bridge((SELECT v::uuid FROM out WHERE k = 'mx_bot'))
          AND public.bot_is_managed_bridge((SELECT v::uuid FROM out WHERE k = 'dc_bot')),
  'bot_is_managed_bridge names the bot of a Matrix and of a Discord bridge');
SELECT ok(NOT public.bot_is_managed_bridge((SELECT v::uuid FROM out WHERE k = 'plain')),
  'an ordinary bot is no managed bridge bot');

-- Grants. --------------------------------------------------------------------------------------
SELECT ok(has_function_privilege('authenticated', 'public.get_owned_bridge_bots()', 'EXECUTE')
          AND NOT has_function_privilege('anon', 'public.get_owned_bridge_bots()', 'EXECUTE'),
  'get_owned_bridge_bots is for signed-in callers');
SELECT ok(NOT has_function_privilege('anon', 'public.bot_is_managed_bridge(uuid)', 'EXECUTE'),
  'anon cannot ask whether a bot is a bridge bot');
SELECT ok(NOT has_function_privilege('authenticated', 'public.guard_bridge_bot_client_write()', 'EXECUTE')
          AND NOT has_function_privilege('authenticated', 'public.guard_bridge_bot_token_client_write()', 'EXECUTE'),
  'the trigger functions are not callable by clients');

-- The legitimate token paths: a setup code redeemed by the gateway. ------------------------------
SELECT ok(public.matrix_bridge_redeem_code((SELECT v FROM out WHERE k = 'mx_code')) ->> 'harmony_token' LIKE 'harmony_bot_%',
  'a Matrix setup code still yields the bridge bot''s token');
SELECT ok(public.discord_bridge_redeem_code((SELECT v FROM out WHERE k = 'dc_code')) ->> 'harmony_token' LIKE 'harmony_bot_%',
  'a Discord setup code still yields the bridge bot''s token');
SELECT is((SELECT count(*)::int FROM public.bot_tokens
            WHERE bot_id IN (SELECT v::uuid FROM out WHERE k IN ('mx_bot', 'dc_bot')) AND is_active),
  2, 'each bridge bot holds one active token');

-- The owner, through the REST surface. -----------------------------------------------------------
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT is((SELECT jsonb_agg(jsonb_build_object('platform', platform, 'server', server_name) ORDER BY platform)
             FROM public.get_owned_bridge_bots()),
  '[{"platform": "discord", "server": "Test Server"}, {"platform": "matrix", "server": "Test Server"}]'::jsonb,
  'get_owned_bridge_bots names the owner''s bridge bots, their platform and server');
SELECT ok(NOT EXISTS (SELECT 1 FROM public.get_owned_bridge_bots() WHERE bot_id = (SELECT v::uuid FROM out WHERE k = 'plain')),
  'and not the ordinary bot');

SELECT throws_ok(format('DELETE FROM public.bots WHERE id = %L', (SELECT v FROM out WHERE k = 'mx_bot')),
  '42501', 'A bridge bot is removed with its bridge, in Server settings > Bridges',
  'the owner cannot delete the Matrix bridge bot');
SELECT throws_ok(format('DELETE FROM public.bots WHERE id = %L', (SELECT v FROM out WHERE k = 'dc_bot')),
  '42501', 'A bridge bot is removed with its bridge, in Server settings > Bridges',
  'nor the Discord bridge bot');
SELECT throws_ok(format('UPDATE public.bots SET is_active = false WHERE id = %L', (SELECT v FROM out WHERE k = 'mx_bot')),
  '42501', 'A bridge bot''s type and state follow its bridge',
  'the owner cannot turn the bridge bot off');
SELECT throws_ok(format('UPDATE public.bots SET bot_type = ''bridge'' WHERE id = %L', (SELECT v FROM out WHERE k = 'mx_bot')),
  '42501', 'A bridge bot''s type and state follow its bridge',
  'nor change its type');
SELECT lives_ok(format('UPDATE public.bots SET display_name = ''Our Matrix relay'', bio = ''Hi'' WHERE id = %L', (SELECT v FROM out WHERE k = 'mx_bot')),
  'the owner still edits its name and description');

SELECT throws_ok(format('SELECT public.rotate_bot_token(%L)', (SELECT v FROM out WHERE k = 'mx_bot')),
  '42501', 'A bridge bot''s token comes from its bridge, in Server settings > Bridges',
  'rotate_bot_token refuses the Matrix bridge bot');
SELECT throws_ok(format('SELECT public.rotate_bot_token(%L)', (SELECT v FROM out WHERE k = 'dc_bot')),
  '42501', 'A bridge bot''s token comes from its bridge, in Server settings > Bridges',
  'and the Discord bridge bot');
SELECT throws_ok(format($q$INSERT INTO public.bot_tokens (bot_id, token_hash, token_prefix, name, scopes)
                           VALUES (%L, repeat('a', 64), 'aaaa', 'mine', ARRAY['bot'])$q$, (SELECT v FROM out WHERE k = 'mx_bot')),
  '42501', 'A bridge bot''s token comes from its bridge, in Server settings > Bridges',
  'the owner cannot insert a token of their choosing');
SELECT throws_ok(format('UPDATE public.bot_tokens SET is_active = false WHERE bot_id = %L', (SELECT v FROM out WHERE k = 'dc_bot')),
  '42501', 'A bridge bot''s token comes from its bridge, in Server settings > Bridges',
  'nor revoke the token the bridge holds');
SELECT throws_ok(format('DELETE FROM public.bot_tokens WHERE bot_id = %L', (SELECT v FROM out WHERE k = 'mx_bot')),
  '42501', 'A bridge bot''s token comes from its bridge, in Server settings > Bridges',
  'nor delete it');
SELECT is((SELECT count(*)::int FROM public.bot_tokens
            WHERE bot_id IN (SELECT v::uuid FROM out WHERE k IN ('mx_bot', 'dc_bot')) AND is_active),
  2, 'the owner still reads the token metadata of both');

-- An ordinary bot is unchanged. ------------------------------------------------------------------
SELECT ok(public.rotate_bot_token((SELECT v::uuid FROM out WHERE k = 'plain')) ->> 'token' LIKE 'harmony_bot_%',
  'rotate_bot_token still serves an ordinary bot');
SELECT lives_ok(format('UPDATE public.bots SET is_active = false, bot_type = ''bridge'' WHERE id = %L', (SELECT v FROM out WHERE k = 'plain')),
  'its owner still changes its type and state');

-- A member who is not the owner. ------------------------------------------------------------------
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is((SELECT count(*)::int FROM public.get_owned_bridge_bots()), 0, 'bob owns no bridge bot');
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');

-- Deleting the bridges retires their bots. -------------------------------------------------------
SELECT lives_ok(format('SELECT public.matrix_bridge_delete(%L)', (SELECT v FROM out WHERE k = 'mx_bridge')),
  'the manager deletes the Matrix bridge');
SELECT lives_ok(format('SELECT public.discord_bridge_delete(%L)', (SELECT v FROM out WHERE k = 'dc_bridge')),
  'and the Discord bridge');
SELECT tests.clear_authentication();
SELECT is((SELECT count(*)::int FROM public.bots WHERE id IN (SELECT v::uuid FROM out WHERE k IN ('mx_bot', 'dc_bot'))),
  0, 'the bridges'' bots, which relayed nothing, went with them');

-- The ordinary bot is deleted by its owner. --------------------------------------------------------
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
WITH d AS (DELETE FROM public.bots WHERE id = (SELECT v::uuid FROM out WHERE k = 'plain') RETURNING 1)
SELECT is((SELECT count(*)::int FROM d), 1, 'the owner deletes an ordinary bot');
SELECT tests.clear_authentication();

SELECT * FROM finish();
ROLLBACK;
