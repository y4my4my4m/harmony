-- 20261201200002_matrix_privacy_scope.sql: a custom Matrix bot lifts only the opt-outs recorded
-- through it and erases only what it relayed; the server's managed bridge keeps the server's reach;
-- calls that name no bot are unchanged.
--
--   server P (alice)  #one, #two
--   M  the managed bridge's bot (matrix_bridges), paired with #one
--   X  a custom Matrix bot paired with #one;  Y  one paired with #two
-- Matrix people are @<name>:example.org. Gateway functions run as postgres, their owner.
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(34);

INSERT INTO public.servers (id, name, owner) VALUES
  ('f4110000-0000-0000-0000-0000000000e1', 'Privacy 411', '11111111-0000-0000-0000-000000000001'),
  ('f4110000-0000-0000-0000-0000000000e2', 'Other 411', '11111111-0000-0000-0000-000000000001');
INSERT INTO public.channels (id, server_id, name, type) VALUES
  ('f4110000-0000-0000-0000-0000000000c1', 'f4110000-0000-0000-0000-0000000000e1', 'one', 0),
  ('f4110000-0000-0000-0000-0000000000c2', 'f4110000-0000-0000-0000-0000000000e1', 'two', 0);
INSERT INTO public.user_servers (user_id, server_id, status) VALUES
  ('11111111-0000-0000-0000-000000000001', 'f4110000-0000-0000-0000-0000000000e1', 'accepted')
ON CONFLICT DO NOTHING;

INSERT INTO public.bots (id, username, display_name, owner_id, bot_type, bridge_platform, is_public) VALUES
  ('f4110000-0000-0000-0000-0000000000a1', 'mx411m', 'Managed', '11111111-0000-0000-0000-000000000001', 'bot', 'matrix', false),
  ('f4110000-0000-0000-0000-0000000000a2', 'mx411x', 'Custom X', '11111111-0000-0000-0000-000000000001', 'bot', 'matrix', false),
  ('f4110000-0000-0000-0000-0000000000a3', 'mx411y', 'Custom Y', '11111111-0000-0000-0000-000000000001', 'bot', 'matrix', false);
INSERT INTO public.bot_server_permissions (bot_id, server_id, installed_by, is_active, read_messages, send_messages, allowed_channel_ids)
SELECT b, 'f4110000-0000-0000-0000-0000000000e1', '11111111-0000-0000-0000-000000000001', true, true, true,
       ARRAY['f4110000-0000-0000-0000-0000000000c1', 'f4110000-0000-0000-0000-0000000000c2']::uuid[]
  FROM unnest(ARRAY['f4110000-0000-0000-0000-0000000000a1', 'f4110000-0000-0000-0000-0000000000a2',
                    'f4110000-0000-0000-0000-0000000000a3']::uuid[]) b;
INSERT INTO public.matrix_bridges (id, server_id, mode, bot_id, created_by) VALUES
  ('f4110000-0000-0000-0000-0000000000f1', 'f4110000-0000-0000-0000-0000000000e1', 'self',
   'f4110000-0000-0000-0000-0000000000a1', '11111111-0000-0000-0000-000000000001');
INSERT INTO public.bridge_channels (bot_id, channel_id, platform, room_id, room_bound) VALUES
  ('f4110000-0000-0000-0000-0000000000a1', 'f4110000-0000-0000-0000-0000000000c1', 'matrix', '!m411:example.org', true),
  ('f4110000-0000-0000-0000-0000000000a2', 'f4110000-0000-0000-0000-0000000000c1', 'matrix', NULL, true),
  ('f4110000-0000-0000-0000-0000000000a3', 'f4110000-0000-0000-0000-0000000000c2', 'matrix', NULL, true);

-- p_n messages of @p_who relayed by bot p_bot into channel p_channel.
CREATE FUNCTION pg_temp.relay(p_bot text, p_channel text, p_who text, p_n integer) RETURNS void LANGUAGE sql AS $fn$
  INSERT INTO public.messages (channel_id, bot_id, content, metadata)
  SELECT ('f4110000-0000-0000-0000-0000000000' || p_channel)::uuid,
         ('f4110000-0000-0000-0000-0000000000' || p_bot)::uuid,
         jsonb_build_array(jsonb_build_object('type', 'text', 'text', p_who || ' ' || i || ' ' || md5(random()::text))),
         jsonb_build_object('matrix_user', jsonb_build_object('id', '@' || p_who || ':example.org', 'username', p_who),
                            'bridge_source', 'matrix', 'bot', true, 'created_via', 'bot_api')
    FROM generate_series(1, p_n) i;
$fn$;
-- Rows of @p_who left, by bot letter: 'M2 X1'.
CREATE FUNCTION pg_temp.left_of(p_who text) RETURNS text LANGUAGE sql AS $fn$
  SELECT COALESCE(string_agg(l || n, ' ' ORDER BY l), '')
    FROM (SELECT CASE m.bot_id WHEN 'f4110000-0000-0000-0000-0000000000a1' THEN 'M'
                               WHEN 'f4110000-0000-0000-0000-0000000000a2' THEN 'X' ELSE 'Y' END AS l, count(*) AS n
            FROM public.messages m
           WHERE m.metadata #>> '{matrix_user,id}' = '@' || p_who || ':example.org'
           GROUP BY 1) s;
$fn$;
CREATE FUNCTION pg_temp.pending(p_who text) RETURNS text LANGUAGE sql AS $fn$
  SELECT COALESCE(o.erase_pending, '-') || ' '
         || COALESCE((SELECT string_agg(CASE x WHEN 'f4110000-0000-0000-0000-0000000000a1' THEN 'M'
                                               WHEN 'f4110000-0000-0000-0000-0000000000a2' THEN 'X' ELSE 'Y' END, ',' ORDER BY x)
                        FROM unnest(o.erase_bot_ids) x), 'all')
    FROM public.bridge_remote_optouts o
   WHERE o.server_id = 'f4110000-0000-0000-0000-0000000000e1' AND o.platform = 'matrix'
     AND o.remote_user_id = '@' || p_who || ':example.org';
$fn$;
CREATE FUNCTION pg_temp.opt(p_who text, p_out boolean, p_bot text) RETURNS boolean LANGUAGE sql AS $fn$
  SELECT (public.bridge_privacy_set_optout('f4110000-0000-0000-0000-0000000000e1', 'matrix', '@' || p_who || ':example.org', p_out,
                                           CASE WHEN p_bot IS NOT NULL THEN ('f4110000-0000-0000-0000-0000000000' || p_bot)::uuid END)
          ->> 'opted_out')::boolean;
$fn$;
CREATE FUNCTION pg_temp.erase(p_who text, p_limit integer, p_bot text) RETURNS jsonb LANGUAGE sql AS $fn$
  SELECT public.bridge_privacy_erase('f4110000-0000-0000-0000-0000000000e1', 'matrix', '@' || p_who || ':example.org', p_limit,
                                     ('f4110000-0000-0000-0000-0000000000' || p_bot)::uuid) - 'removed';
$fn$;
CREATE FUNCTION pg_temp.recorder(p_who text) RETURNS text LANGUAGE sql AS $fn$
  SELECT CASE o.self_bot_id WHEN 'f4110000-0000-0000-0000-0000000000a1' THEN 'M'
                            WHEN 'f4110000-0000-0000-0000-0000000000a2' THEN 'X'
                            WHEN 'f4110000-0000-0000-0000-0000000000a3' THEN 'Y' END
    FROM public.bridge_remote_optouts o
   WHERE o.server_id = 'f4110000-0000-0000-0000-0000000000e1' AND o.platform = 'matrix'
     AND o.remote_user_id = '@' || p_who || ':example.org';
$fn$;

-- source, self_opted_out and recorder of @p_who's row, read in a statement of its own.
CREATE FUNCTION pg_temp.row_of(p_who text) RETURNS text LANGUAGE sql AS $fn$
  SELECT o.source || ' ' || o.self_opted_out || ' ' || COALESCE(pg_temp.recorder(p_who), '-')
    FROM public.bridge_remote_optouts o
   WHERE o.server_id = 'f4110000-0000-0000-0000-0000000000e1' AND o.platform = 'matrix'
     AND o.remote_user_id = '@' || p_who || ':example.org';
$fn$;

-- Scope and grants. ----------------------------------------------------------------------------
SELECT is(public.bridge_privacy_bot_scope('f4110000-0000-0000-0000-0000000000e1', 'matrix', 'f4110000-0000-0000-0000-0000000000a1'),
  NULL, 'the managed bridge reaches the whole server');
SELECT is(public.bridge_privacy_bot_scope('f4110000-0000-0000-0000-0000000000e1', 'matrix', 'f4110000-0000-0000-0000-0000000000a2'),
  ARRAY['f4110000-0000-0000-0000-0000000000a2']::uuid[], 'a custom bot reaches what it relayed');
SELECT is(public.bridge_privacy_bot_scope('f4110000-0000-0000-0000-0000000000e1', 'matrix', NULL), NULL,
  'a call naming no bot keeps the server''s reach');
SELECT is(public.bridge_privacy_bot_scope('f4110000-0000-0000-0000-0000000000e2', 'matrix', 'f4110000-0000-0000-0000-0000000000a1'),
  ARRAY['f4110000-0000-0000-0000-0000000000a1']::uuid[], 'a managed bridge has no reach over another server');
SELECT ok(has_function_privilege('service_role', 'public.bridge_privacy_set_optout(uuid, text, text, boolean, uuid)', 'EXECUTE')
          AND has_function_privilege('service_role', 'public.bridge_privacy_erase(uuid, text, text, integer, uuid)', 'EXECUTE')
          AND NOT has_function_privilege('authenticated', 'public.bridge_privacy_set_optout(uuid, text, text, boolean, uuid)', 'EXECUTE')
          AND NOT has_function_privilege('anon', 'public.bridge_privacy_erase(uuid, text, text, integer, uuid)', 'EXECUTE'),
  'the forms naming a bot are the gateway''s alone');
SELECT ok(NOT has_function_privilege('service_role', 'public.bridge_privacy_bot_scope(uuid, text, uuid)', 'EXECUTE')
          AND NOT has_function_privilege('service_role', 'public.bridge_privacy_erase_core(uuid, text, text, integer, uuid[])', 'EXECUTE')
          AND NOT has_function_privilege('service_role', 'public.bridge_privacy_mark_pending(uuid, text, text, text, jsonb, uuid[])', 'EXECUTE'),
  'the internal helpers are their owner''s alone');

-- Who lifts a person's opt-out. ----------------------------------------------------------------
SELECT ok(pg_temp.opt('a', true, 'a2') AND pg_temp.recorder('a') = 'X', 'an opt-out through X records X');
SELECT ok(pg_temp.opt('a', false, 'a3'), 'Y cannot lift it: the person stays opted out');
SELECT ok(pg_temp.opt('a', true, 'a3') AND pg_temp.recorder('a') = 'X', 'an opt-out through Y again keeps X as the recorder');
SELECT ok(pg_temp.opt('a', false, 'a3'), 'so Y still cannot lift it');
SELECT ok(NOT pg_temp.opt('a', false, 'a2'), 'X lifts it');
SELECT ok(pg_temp.opt('b', true, 'a1') AND pg_temp.opt('b', false, 'a2'), 'X cannot lift an opt-out recorded through the managed bridge');
SELECT ok(NOT pg_temp.opt('b', false, 'a1'), 'the managed bridge lifts it');
SELECT ok(pg_temp.opt('c', true, 'a2') AND NOT pg_temp.opt('c', false, 'a1'), 'the managed bridge lifts an opt-out recorded through X');
SELECT ok(pg_temp.opt('d', true, 'a2') AND NOT pg_temp.opt('d', false, NULL), 'a call naming no bot lifts it as before');

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT public.bridge_privacy_remove_remote_user('f4110000-0000-0000-0000-0000000000e1', 'matrix', '@f:example.org');
SELECT tests.clear_authentication();
SELECT ok(pg_temp.opt('f', true, 'a2') AND pg_temp.opt('f', false, 'a3') AND pg_temp.row_of('f') = 'manager true X',
  'beside a manager''s removal, Y leaves the person''s own opt-out through X standing');
SELECT ok(pg_temp.opt('f', false, 'a2') AND pg_temp.row_of('f') = 'manager false -',
  'X lifts it; the removal stays');

-- An erase by a custom bot. --------------------------------------------------------------------
SELECT pg_temp.relay('a1', 'c1', 'e', 2), pg_temp.relay('a2', 'c1', 'e', 3), pg_temp.relay('a3', 'c2', 'e', 2);
-- On a message the managed bridge relayed: @e's reaction relayed by X, and one relayed by M.
INSERT INTO public.reactions (message_id, bot_id, custom_emoji_content, metadata)
SELECT m.id, b.bot, b.emoji, jsonb_build_object('matrix_user', jsonb_build_object('id', '@e:example.org', 'username', 'e'))
  FROM (SELECT id FROM public.messages
         WHERE metadata #>> '{matrix_user,id}' = '@e:example.org' AND bot_id = 'f4110000-0000-0000-0000-0000000000a1'
         LIMIT 1) m
 CROSS JOIN (VALUES ('f4110000-0000-0000-0000-0000000000a2'::uuid, 'x'), ('f4110000-0000-0000-0000-0000000000a1'::uuid, 'm')) b(bot, emoji);
SELECT is(pg_temp.erase('e', 200, 'a2'), '{"opted_out": true, "erased": 3, "more": false}'::jsonb,
  'X''s erase deletes the three messages X relayed');
SELECT is(pg_temp.left_of('e'), 'M2 Y2', 'what the managed bridge and Y relayed stays');
SELECT is((SELECT string_agg(custom_emoji_content, ' ' ORDER BY custom_emoji_content)
             FROM public.reactions WHERE metadata #>> '{matrix_user,id}' = '@e:example.org'),
  'm', 'of @e''s reactions on a message the managed bridge relayed, X''s alone is gone');
SELECT ok(pg_temp.recorder('e') = 'X' AND pg_temp.pending('e') = '- all',
  'the person is opted out through X, with nothing pending');

-- Pending erases keep their scope. -------------------------------------------------------------
SELECT pg_temp.relay('a1', 'c1', 'g', 2), pg_temp.relay('a2', 'c1', 'g', 3), pg_temp.relay('a3', 'c2', 'g', 3);
SELECT is(pg_temp.erase('g', 1, 'a2') -> 'more', 'true'::jsonb, 'a batch of X''s erase leaves more');
SELECT is(pg_temp.pending('g'), 'self X', 'the pending erase covers X''s rows');
SELECT is(pg_temp.erase('g', 1, 'a3') -> 'more', 'true'::jsonb, 'Y''s erase leaves more too');
SELECT is(pg_temp.pending('g'), 'self X,Y', 'the pending erase covers X''s and Y''s rows');
SELECT is(pg_temp.erase('g', 10, 'a3') -> 'erased', '2'::jsonb, 'Y''s next erase deletes the rest of Y''s');
SELECT is(pg_temp.pending('g'), 'self X', 'X''s part stays pending');
SELECT is(public.bridge_privacy_erase_tail('f4110000-0000-0000-0000-0000000000e1', 'matrix', '@g:example.org', 200) - 'removed',
  '{"opted_out": true, "erased": 2, "more": false}'::jsonb, 'the tail finishes X''s part');
SELECT is(pg_temp.left_of('g') || ' / ' || pg_temp.pending('g'), 'M2 / - all', 'the managed bridge''s rows stay, nothing is pending');
SELECT is(pg_temp.erase('g', 200, 'a1') -> 'erased', '2'::jsonb, 'the managed bridge''s erase reaches its own rows');

-- A narrower erase does not end a wider one. -----------------------------------------------------
SELECT pg_temp.relay('a1', 'c1', 'h', 2), pg_temp.relay('a2', 'c1', 'h', 1);
SELECT is(pg_temp.erase('h', 1, 'a1') -> 'more', 'true'::jsonb, 'a batch of the managed bridge''s erase leaves more');
SELECT is(pg_temp.pending('h'), 'self all', 'its pending erase covers every relayed row');
SELECT is(pg_temp.erase('h', 10, 'a2') || jsonb_build_object('pending', pg_temp.pending('h')),
  '{"opted_out": true, "erased": 1, "more": false, "pending": "self all"}'::jsonb,
  'X''s finished erase leaves the wider one pending');
SELECT is(public.bridge_privacy_erase_tail('f4110000-0000-0000-0000-0000000000e1', 'matrix', '@h:example.org', 200) ->> 'erased',
  '1', 'the tail finishes it');

SELECT * FROM finish();
ROLLBACK;
