-- 20261201200005_matrix_bridge_report_scope.sql: an instance bridge's managers see the rooms their
-- pairs bind alone; a self-run or hosted bridge out of its room unbinds it.
--
--   A, B   instance bridges of servers A and B (one connection), A's #a bound to !a, B's #b to !b
--   C, D   self-run bridges of servers C and D; C's #c bound to !c, D's #d names !c, unbound
--   H      a hosted bridge of server H, #h bound to !h
-- Gateway functions run as postgres, their owner.
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(16);

INSERT INTO public.servers (id, name, owner)
SELECT ('f4140000-0000-0000-0000-0000000000e' || x)::uuid, 'Server ' || x, '11111111-0000-0000-0000-000000000001'
  FROM unnest(ARRAY['1', '2', '3', '4', '5']) x;
INSERT INTO public.channels (id, server_id, name, type)
SELECT ('f4140000-0000-0000-0000-0000000000c' || x)::uuid, ('f4140000-0000-0000-0000-0000000000e' || x)::uuid, 'ch' || x, 0
  FROM unnest(ARRAY['1', '2', '3', '4', '5']) x;
INSERT INTO public.bots (id, username, display_name, owner_id, bot_type, bridge_platform, is_public)
SELECT ('f4140000-0000-0000-0000-0000000000b' || x)::uuid, 'mx414' || x, 'Matrix Bridge', '11111111-0000-0000-0000-000000000001',
       'bot', 'matrix', false
  FROM unnest(ARRAY['1', '2', '3', '4', '5']) x;
INSERT INTO public.matrix_bridges (id, server_id, mode, bot_id, created_by)
SELECT ('f4140000-0000-0000-0000-0000000000f' || x)::uuid, ('f4140000-0000-0000-0000-0000000000e' || x)::uuid, m,
       ('f4140000-0000-0000-0000-0000000000b' || x)::uuid, '11111111-0000-0000-0000-000000000001'
  FROM (VALUES ('1', 'instance'), ('2', 'instance'), ('3', 'self'), ('4', 'self'), ('5', 'hosted')) v(x, m);
INSERT INTO public.bot_server_permissions (bot_id, server_id, installed_by, is_active, read_messages, send_messages, allowed_channel_ids)
SELECT ('f4140000-0000-0000-0000-0000000000b' || x)::uuid, ('f4140000-0000-0000-0000-0000000000e' || x)::uuid,
       '11111111-0000-0000-0000-000000000001', true, true, true, ARRAY[]::uuid[]
  FROM unnest(ARRAY['1', '2', '3', '4', '5']) x;
INSERT INTO public.bridge_channels (bot_id, channel_id, platform, room_id, room_bound)
SELECT ('f4140000-0000-0000-0000-0000000000b' || x)::uuid, ('f4140000-0000-0000-0000-0000000000c' || x)::uuid, 'matrix', r, b
  FROM (VALUES ('1', '!a:example.org', true), ('2', '!b:example.org', true), ('3', '!c:example.org', true),
               ('4', '!c:example.org', false), ('5', '!h:example.org', true)) v(x, r, b);

CREATE FUNCTION pg_temp.report(p_bot text, p_pairs jsonb, p_rooms text[] DEFAULT ARRAY[]::text[]) RETURNS jsonb LANGUAGE sql AS $fn$
  SELECT public.matrix_bridge_report_status(
    ('f4140000-0000-0000-0000-0000000000b' || p_bot)::uuid, 'account',
    '{"ready": true, "user_id": "@bridge:example.org", "problems": []}'::jsonb,
    jsonb_build_object('rooms', COALESCE((SELECT jsonb_agg(jsonb_build_object('room_id', r, 'name', 'Room ' || r, 'encrypted', false,
                                                                              'can_send', true, 'invited', false, 'members', 3) ORDER BY o)
                                            FROM unnest(p_rooms) WITH ORDINALITY u(r, o)), '[]'::jsonb)),
    '0.3.0', p_pairs)
$fn$;
CREATE FUNCTION pg_temp.shown(p_bridge text) RETURNS text LANGUAGE sql AS $fn$
  SELECT COALESCE(string_agg(x ->> 'room_id', ' ' ORDER BY o), '')
    FROM jsonb_array_elements(public.matrix_bridge_json(('f4140000-0000-0000-0000-0000000000f' || p_bridge)::uuid) #> '{snapshot,rooms}')
         WITH ORDINALITY j(x, o)
$fn$;
CREATE FUNCTION pg_temp.pair(p_n text) RETURNS text LANGUAGE sql AS $fn$
  SELECT bc.room_id || ' ' || bc.room_bound || ' ' || COALESCE(bc.state, '-') || ' ' || COALESCE(bc.state_error, '-')
    FROM public.bridge_channels bc
   WHERE bc.bot_id = ('f4140000-0000-0000-0000-0000000000b' || p_n)::uuid
$fn$;
-- SQLSTATE of the bridge binding its channel to p_room; 'ok' when bound.
CREATE FUNCTION pg_temp.bind(p_n text, p_room text) RETURNS text LANGUAGE plpgsql AS $fn$
BEGIN
  PERFORM public.matrix_bridge_bind_room(('f4140000-0000-0000-0000-0000000000b' || p_n)::uuid,
                                         ('f4140000-0000-0000-0000-0000000000c' || p_n)::uuid, p_room);
  RETURN 'ok';
EXCEPTION WHEN OTHERS THEN
  RETURN SQLSTATE;
END;
$fn$;
CREATE FUNCTION pg_temp.err(p_n text, p_error text) RETURNS jsonb LANGUAGE sql AS $fn$
  SELECT jsonb_build_array(jsonb_build_object('channel_id', 'f4140000-0000-0000-0000-0000000000c' || p_n,
                                              'state', 'error', 'error', p_error))
$fn$;

-- What an instance bridge's managers see. -------------------------------------------------------
SELECT is(pg_temp.report('1', '[]', ARRAY['!x:example.org', '!b:example.org', '!a:example.org']), '{"ok": true}'::jsonb,
  'the instance host reports A with rooms of other servers');
SELECT is(pg_temp.shown('1'), '!a:example.org', 'A''s managers see the room its pair binds alone');
UPDATE public.bridge_channels SET room_id = '!x:example.org' WHERE bot_id = 'f4140000-0000-0000-0000-0000000000b1';
SELECT is(pg_temp.shown('1'), '!x:example.org', 'a room the host listed before it was linked shows once linked');
UPDATE public.bridge_channels SET room_bound = false WHERE bot_id = 'f4140000-0000-0000-0000-0000000000b1';
SELECT is(pg_temp.shown('1'), '', 'a room no longer bound is no longer shown');

SELECT is(pg_temp.report('3', '[]', ARRAY['!x:example.org', '!c:example.org']), '{"ok": true}'::jsonb, 'a self-run bridge reports');
SELECT is(pg_temp.shown('3'), '!x:example.org !c:example.org', 'and its managers see every room of their own account');

-- A self-run bridge out of its room unbinds it. ------------------------------------------------------
SELECT is(pg_temp.bind('4', '!c:example.org'), 'ok', 'D binds the room C holds as well: neither proved it');
SELECT is(pg_temp.report('3', pg_temp.err('3', 'cannot_send')) || jsonb_build_object('pair', pg_temp.pair('3')),
  '{"ok": true, "pair": "!c:example.org true error cannot_send"}'::jsonb, 'a pair C cannot send in stays bound');
SELECT is(pg_temp.report('3', pg_temp.err('3', 'not_invited')), '{"ok": true}'::jsonb, 'C reports it is out of the room');
SELECT is(pg_temp.pair('3'), '!c:example.org false error not_invited', 'its pair keeps the room, unbound, with the error');
SELECT is(pg_temp.bind('3', '!c:example.org'), 'ok', 'invited again, C binds it again');
SELECT is(pg_temp.report('3', pg_temp.err('3', 'room_not_found')) || jsonb_build_object('pair', pg_temp.pair('3')),
  '{"ok": true, "pair": "!c:example.org false error room_not_found"}'::jsonb, 'a room C cannot find is unbound too');
SELECT is((SELECT room_bound FROM public.bridge_channels WHERE bot_id = 'f4140000-0000-0000-0000-0000000000b4'), true, 'D keeps the room C lost');
SELECT is(pg_temp.bind('3', '!c:example.org'), 'ok', 'and C, back in the room, binds it beside D');

SELECT is(pg_temp.report('5', pg_temp.err('5', 'not_invited')) || jsonb_build_object('pair', pg_temp.pair('5')),
  '{"ok": true, "pair": "!h:example.org false error not_invited"}'::jsonb, 'a hosted bridge out of its room unbinds it');
SELECT is(pg_temp.report('2', pg_temp.err('2', 'not_invited')) || jsonb_build_object('pair', pg_temp.pair('2')),
  '{"ok": true, "pair": "!b:example.org true error not_invited"}'::jsonb, 'an instance bridge''s room, linked by a code, stays bound');

SELECT * FROM finish();
ROLLBACK;
