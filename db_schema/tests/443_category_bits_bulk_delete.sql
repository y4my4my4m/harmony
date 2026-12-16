-- 20261214100001_category_bits_bulk_delete.sql and list_forum_posts of 20261203100002.
--   set_category_permissions: a save without the harmony-permission-bits preference (a client
--     before 1.9.10) moves MANAGE_THREADS (4294967296) with MANAGE_CHANNELS (4); a save with it
--     keeps the bits as sent. SEND_MESSAGES 4096, MANAGE_ROLES 8.
--   tg_profile_message_counter: deletes count down by author once per statement, as single
--     decrements floored at 0 would: single, multi-row, thread and channel deletes.
--   broadcast_message_reaction_event: a reaction deleted with its message broadcasts nothing.
--   list_forum_posts: without p_sort, the forum's default sort.
--
-- Fixture server_1: alice owns it, bob is a member. Added: roles d4430000…01xx, categories
-- d4430000…e1 (synced channel …c1), …e2, …e3, channel …cd, forums …f1 (default sort creation)
-- and …f2 (no settings row).
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(26);

CREATE FUNCTION pg_temp.v(p_key text) RETURNS text LANGUAGE sql STABLE AS $fn$
  SELECT current_setting('t443.' || p_key)
$fn$;
CREATE FUNCTION pg_temp.keep(p_key text, p_value text) RETURNS void LANGUAGE sql AS $fn$
  SELECT set_config('t443.' || p_key, p_value, true)
$fn$;
-- A category row's masks as allow/deny.
CREATE FUNCTION pg_temp.masks(p_category uuid, p_role uuid) RETURNS text LANGUAGE sql STABLE AS $fn$
  SELECT COALESCE((SELECT o.allow_permissions || '/' || o.deny_permissions
                     FROM public.channel_category_permission_overrides o
                    WHERE o.category_id = p_category AND o.role_id = p_role), 'none')
$fn$;
-- message_count of alice and bob, less what pg_temp.keep stored under p_key.
CREATE FUNCTION pg_temp.counted(p_key text) RETURNS text LANGUAGE sql STABLE AS $fn$
  SELECT ((SELECT message_count FROM public.profiles WHERE id = '11111111-0000-0000-0000-000000000001')
          - split_part(current_setting('t443.' || p_key), '/', 1)::bigint)
         || '/' ||
         ((SELECT message_count FROM public.profiles WHERE id = '22222222-0000-0000-0000-000000000002')
          - split_part(current_setting('t443.' || p_key), '/', 2)::bigint)
$fn$;
CREATE FUNCTION pg_temp.counts() RETURNS text LANGUAGE sql STABLE AS $fn$
  SELECT (SELECT message_count FROM public.profiles WHERE id = '11111111-0000-0000-0000-000000000001')
         || '/' ||
         (SELECT message_count FROM public.profiles WHERE id = '22222222-0000-0000-0000-000000000002')
$fn$;

-- ---------------------------------------------------------------------------
-- Category templates
-- ---------------------------------------------------------------------------
INSERT INTO public.server_roles (id, server_id, name, position, permissions) VALUES
  ('d4430000-0000-0000-0000-000000000101', '55555555-0000-0000-0000-000000000005', 'Drop443', 2, 0),
  ('d4430000-0000-0000-0000-000000000102', '55555555-0000-0000-0000-000000000005', 'Grant443', 2, 0),
  ('d4430000-0000-0000-0000-000000000103', '55555555-0000-0000-0000-000000000005', 'KeepOff443', 2, 0),
  ('d4430000-0000-0000-0000-000000000104', '55555555-0000-0000-0000-000000000005', 'KeepOn443', 2, 0),
  ('d4430000-0000-0000-0000-000000000105', '55555555-0000-0000-0000-000000000005', 'Move443', 2, 0),
  ('d4430000-0000-0000-0000-000000000106', '55555555-0000-0000-0000-000000000005', 'Alone443', 2, 0),
  ('d4430000-0000-0000-0000-000000000107', '55555555-0000-0000-0000-000000000005', 'Named443', 2, 0),
  ('d4430000-0000-0000-0000-000000000108', '55555555-0000-0000-0000-000000000005', 'Cleared443', 2, 0),
  ('d4430000-0000-0000-0000-000000000109', '55555555-0000-0000-0000-000000000005', 'Managers443', 9, 12),
  ('d4430000-0000-0000-0000-000000000110', '55555555-0000-0000-0000-000000000005', 'Below443', 1, 0);
INSERT INTO public.user_roles (user_id, role_id, server_id) VALUES
  ('22222222-0000-0000-0000-000000000002', 'd4430000-0000-0000-0000-000000000109', '55555555-0000-0000-0000-000000000005');
INSERT INTO public.channel_categories (id, server_id, name, "order") VALUES
  ('d4430000-0000-0000-0000-0000000000e1', '55555555-0000-0000-0000-000000000005', 'Old client 443', 21),
  ('d4430000-0000-0000-0000-0000000000e2', '55555555-0000-0000-0000-000000000005', 'New client 443', 22),
  ('d4430000-0000-0000-0000-0000000000e3', '55555555-0000-0000-0000-000000000005', 'Guarded 443', 23);
INSERT INTO public.channel_category_permission_overrides (category_id, target_type, role_id, allow_permissions, deny_permissions) VALUES
  ('d4430000-0000-0000-0000-0000000000e1', 'role', 'd4430000-0000-0000-0000-000000000101', 4294967300, 0),
  ('d4430000-0000-0000-0000-0000000000e1', 'role', 'd4430000-0000-0000-0000-000000000103', 4, 0),
  ('d4430000-0000-0000-0000-0000000000e1', 'role', 'd4430000-0000-0000-0000-000000000104', 4294967300, 0),
  ('d4430000-0000-0000-0000-0000000000e1', 'role', 'd4430000-0000-0000-0000-000000000105', 4294967300, 0),
  ('d4430000-0000-0000-0000-0000000000e1', 'role', 'd4430000-0000-0000-0000-000000000106', 4294967296, 0),
  ('d4430000-0000-0000-0000-0000000000e2', 'role', 'd4430000-0000-0000-0000-000000000107', 4294967300, 0),
  ('d4430000-0000-0000-0000-0000000000e2', 'role', 'd4430000-0000-0000-0000-000000000108', 4294967300, 0);
-- Created after the template: it inherits it and stays synced.
INSERT INTO public.channels (id, server_id, name, type, category) VALUES
  ('d4430000-0000-0000-0000-0000000000c1', '55555555-0000-0000-0000-000000000005', 'synced443', 0,
   'd4430000-0000-0000-0000-0000000000e1');

-- A client before 1.9.10 sends each stored mask back with its own bits changed: bit 32 rides
-- along as stored. A mask built from names alone (KeepOn443) carries no bit 32.
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT set_config('request.headers', '', true) IS NOT NULL;
SELECT public.set_category_permissions('d4430000-0000-0000-0000-0000000000e1', '[
  {"target_type": "role", "role_id": "d4430000-0000-0000-0000-000000000101", "allow_permissions": "4294971392", "deny_permissions": "0"},
  {"target_type": "role", "role_id": "d4430000-0000-0000-0000-000000000102", "allow_permissions": "4", "deny_permissions": "0"},
  {"target_type": "role", "role_id": "d4430000-0000-0000-0000-000000000103", "allow_permissions": "4100", "deny_permissions": "0"},
  {"target_type": "role", "role_id": "d4430000-0000-0000-0000-000000000104", "allow_permissions": "4100", "deny_permissions": "0"},
  {"target_type": "role", "role_id": "d4430000-0000-0000-0000-000000000105", "allow_permissions": "4294967296", "deny_permissions": "4"},
  {"target_type": "role", "role_id": "d4430000-0000-0000-0000-000000000106", "allow_permissions": "4294967296", "deny_permissions": "4"}
]'::jsonb) IS NOT NULL;
SELECT set_config('request.headers', '{"prefer": "harmony-permission-bits=8589934591"}', true) IS NOT NULL;
SELECT public.set_category_permissions('d4430000-0000-0000-0000-0000000000e2', '[
  {"target_type": "role", "role_id": "d4430000-0000-0000-0000-000000000107", "allow_permissions": "4294967296", "deny_permissions": "0"},
  {"target_type": "role", "role_id": "d4430000-0000-0000-0000-000000000108", "allow_permissions": "4", "deny_permissions": "0"}
]'::jsonb) IS NOT NULL;
SELECT set_config('request.headers', '', true) IS NOT NULL;
SELECT tests.clear_authentication();

SELECT is(pg_temp.masks('d4430000-0000-0000-0000-0000000000e1', 'd4430000-0000-0000-0000-000000000101'), '4096/0',
          'a save without the preference that drops MANAGE_CHANNELS drops MANAGE_THREADS');
SELECT is(pg_temp.masks('d4430000-0000-0000-0000-0000000000e1', 'd4430000-0000-0000-0000-000000000102'), '4294967300/0',
          'one that grants MANAGE_CHANNELS grants MANAGE_THREADS');
SELECT is(pg_temp.masks('d4430000-0000-0000-0000-0000000000e1', 'd4430000-0000-0000-0000-000000000103'), '4100/0',
          'one that keeps MANAGE_CHANNELS keeps MANAGE_THREADS as stored: off');
SELECT is(pg_temp.masks('d4430000-0000-0000-0000-0000000000e1', 'd4430000-0000-0000-0000-000000000104'), '4294971396/0',
          'or on, from a mask that does not name it');
SELECT is(pg_temp.masks('d4430000-0000-0000-0000-0000000000e1', 'd4430000-0000-0000-0000-000000000105'), '0/4294967300',
          'moving MANAGE_CHANNELS from allow to deny moves MANAGE_THREADS with it');
SELECT is(pg_temp.masks('d4430000-0000-0000-0000-0000000000e1', 'd4430000-0000-0000-0000-000000000106'), '0/4294967300',
          'a deny of MANAGE_CHANNELS takes MANAGE_THREADS from an allow the save left: no bit in both');
SELECT is((SELECT o.allow_permissions || '/' || o.deny_permissions FROM public.channel_permission_overrides o
            WHERE o.channel_id = 'd4430000-0000-0000-0000-0000000000c1'
              AND o.role_id = 'd4430000-0000-0000-0000-000000000105'),
          '0/4294967300', 'the synced channel takes the template as stored');
SELECT is(pg_temp.masks('d4430000-0000-0000-0000-0000000000e2', 'd4430000-0000-0000-0000-000000000107'), '4294967296/0',
          'a save naming bit 32 keeps MANAGE_THREADS apart from MANAGE_CHANNELS');
SELECT is(pg_temp.masks('d4430000-0000-0000-0000-0000000000e2', 'd4430000-0000-0000-0000-000000000108'), '4/0',
          'and removes it apart from MANAGE_CHANNELS');

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT public.set_category_permissions('d4430000-0000-0000-0000-0000000000e3',
    '[{"target_type": "role", "role_id": "d4430000-0000-0000-0000-000000000110", "allow_permissions": "4", "deny_permissions": "0"}]'::jsonb)
    IS NOT NULL;
SELECT tests.clear_authentication();
SELECT is(pg_temp.masks('d4430000-0000-0000-0000-0000000000e3', 'd4430000-0000-0000-0000-000000000110'), '4/0',
          'MANAGE_THREADS follows MANAGE_CHANNELS only from a writer who holds it');

-- ---------------------------------------------------------------------------
-- profiles.message_count
-- ---------------------------------------------------------------------------
SELECT pg_temp.keep('start', pg_temp.counts());
INSERT INTO public.messages (id, channel_id, user_id, content) VALUES
  ('d4430000-0000-0000-0000-000000000201', '66666666-0000-0000-0000-000000000006', '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"b1"}]'),
  ('d4430000-0000-0000-0000-000000000202', '66666666-0000-0000-0000-000000000006', '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"b2"}]'),
  ('d4430000-0000-0000-0000-000000000203', '66666666-0000-0000-0000-000000000006', '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"b3"}]'),
  ('d4430000-0000-0000-0000-000000000204', '66666666-0000-0000-0000-000000000006', '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"b4"}]'),
  ('d4430000-0000-0000-0000-000000000205', '66666666-0000-0000-0000-000000000006', '11111111-0000-0000-0000-000000000001', '[{"type":"text","text":"a1"}]'),
  ('d4430000-0000-0000-0000-000000000206', '66666666-0000-0000-0000-000000000006', '11111111-0000-0000-0000-000000000001', '[{"type":"text","text":"a2"}]'),
  ('d4430000-0000-0000-0000-000000000207', '66666666-0000-0000-0000-000000000006', '11111111-0000-0000-0000-000000000001', '[{"type":"text","text":"a3"}]');
INSERT INTO public.messages (id, channel_id, content, is_system, metadata) VALUES
  ('d4430000-0000-0000-0000-000000000208', '66666666-0000-0000-0000-000000000006', '[{"type":"text","text":"system"}]', true,
   '{"type": "pins_add"}');
SELECT is(pg_temp.counted('start'), '3/4', 'inserts count one each');

DELETE FROM public.messages WHERE id = 'd4430000-0000-0000-0000-000000000201';
SELECT is(pg_temp.counted('start'), '3/3', 'a single delete counts one down');

DELETE FROM public.messages WHERE id IN ('d4430000-0000-0000-0000-000000000202', 'd4430000-0000-0000-0000-000000000203',
                                         'd4430000-0000-0000-0000-000000000205', 'd4430000-0000-0000-0000-000000000208');
SELECT is(pg_temp.counted('start'), '2/1', 'a delete of several counts each author down by theirs; a row without one counts for none');

INSERT INTO public.messages (id, channel_id, user_id, content) VALUES
  ('d4430000-0000-0000-0000-000000000209', '66666666-0000-0000-0000-000000000006', '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"b5"}]'),
  ('d4430000-0000-0000-0000-000000000210', '66666666-0000-0000-0000-000000000006', '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"b6"}]');
UPDATE public.profiles SET message_count = 1 WHERE id = '22222222-0000-0000-0000-000000000002';
DELETE FROM public.messages WHERE id IN ('d4430000-0000-0000-0000-000000000204', 'd4430000-0000-0000-0000-000000000209',
                                         'd4430000-0000-0000-0000-000000000210');
SELECT is((SELECT message_count FROM public.profiles WHERE id = '22222222-0000-0000-0000-000000000002'), 0::bigint,
          'a count below the rows deleted stops at 0');

-- A thread's replies go in one statement of delete_thread_messages.
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by) VALUES
  ('d4430000-0000-0000-0000-0000000002a1', '66666666-0000-0000-0000-000000000006', 'd4430000-0000-0000-0000-000000000206',
   'Counted', '11111111-0000-0000-0000-000000000001');
INSERT INTO public.messages (channel_id, thread_id, user_id, content)
SELECT '66666666-0000-0000-0000-000000000006', 'd4430000-0000-0000-0000-0000000002a1',
       CASE WHEN g <= 3 THEN '22222222-0000-0000-0000-000000000002'::uuid ELSE '11111111-0000-0000-0000-000000000001'::uuid END,
       jsonb_build_array(jsonb_build_object('type', 'text', 'text', 'reply ' || g))
  FROM generate_series(1, 5) g;
SELECT pg_temp.keep('thread', pg_temp.counts());
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
DELETE FROM public.threads WHERE id = 'd4430000-0000-0000-0000-0000000002a1';
SELECT tests.clear_authentication();
SELECT is(pg_temp.counted('thread'), '-2/-3', 'a thread delete counts its repliers down by theirs');

INSERT INTO public.channels (id, server_id, name, type) VALUES
  ('d4430000-0000-0000-0000-0000000000cd', '55555555-0000-0000-0000-000000000005', 'gone443', 0);
INSERT INTO public.messages (channel_id, user_id, content) VALUES
  ('d4430000-0000-0000-0000-0000000000cd', '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"c1"}]'),
  ('d4430000-0000-0000-0000-0000000000cd', '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"c2"}]'),
  ('d4430000-0000-0000-0000-0000000000cd', '11111111-0000-0000-0000-000000000001', '[{"type":"text","text":"c3"}]');
SELECT pg_temp.keep('channel', pg_temp.counts());
DELETE FROM public.channels WHERE id = 'd4430000-0000-0000-0000-0000000000cd';
SELECT is(pg_temp.counted('channel'), '-1/-2', 'a channel delete counts its authors down by theirs');

SELECT is((SELECT (t.tgtype & 1) = 0 AND t.tgoldtable = 'old_rows' FROM pg_trigger t
            WHERE t.tgrelid = 'public.messages'::regclass AND t.tgname = 'trg_profile_message_counter_del'),
          true, 'the delete counter runs once per statement over its transition table');

-- ---------------------------------------------------------------------------
-- Reaction broadcasts
-- ---------------------------------------------------------------------------
INSERT INTO public.messages (id, channel_id, user_id, content) VALUES
  ('d4430000-0000-0000-0000-000000000301', '66666666-0000-0000-0000-000000000006', '11111111-0000-0000-0000-000000000001', '[{"type":"text","text":"r1"}]'),
  ('d4430000-0000-0000-0000-000000000302', '66666666-0000-0000-0000-000000000006', '11111111-0000-0000-0000-000000000001', '[{"type":"text","text":"r2"}]');
INSERT INTO public.reactions (message_id, user_id, custom_emoji_content) VALUES
  ('d4430000-0000-0000-0000-000000000301', '11111111-0000-0000-0000-000000000001', '👍'),
  ('d4430000-0000-0000-0000-000000000301', '22222222-0000-0000-0000-000000000002', '👍'),
  ('d4430000-0000-0000-0000-000000000302', '22222222-0000-0000-0000-000000000002', '👍');
CREATE FUNCTION pg_temp.removals(p_message text) RETURNS bigint LANGUAGE sql STABLE AS $fn$
  SELECT count(*) FROM realtime.messages r
   WHERE r.event = 'reaction_event' AND r.payload ->> 'type' = 'reaction:delete' AND r.payload ->> 'message_id' = p_message
$fn$;

DELETE FROM public.reactions WHERE message_id = 'd4430000-0000-0000-0000-000000000302';
SELECT is(pg_temp.removals('d4430000-0000-0000-0000-000000000302'), 1::bigint, 'a reaction removed is broadcast');
DELETE FROM public.messages WHERE id = 'd4430000-0000-0000-0000-000000000301';
SELECT is((SELECT count(*) FROM public.reactions WHERE message_id = 'd4430000-0000-0000-0000-000000000301'), 0::bigint,
          'a deleted message takes its reactions');
SELECT is(pg_temp.removals('d4430000-0000-0000-0000-000000000301'), 0::bigint, 'and broadcasts none of them');

-- ---------------------------------------------------------------------------
-- list_forum_posts without a sort
-- ---------------------------------------------------------------------------
INSERT INTO public.channels (id, server_id, name, type) VALUES
  ('d4430000-0000-0000-0000-0000000000f1', '55555555-0000-0000-0000-000000000005', 'bycreation443', 15),
  ('d4430000-0000-0000-0000-0000000000f2', '55555555-0000-0000-0000-000000000005', 'nosettings443', 15);
INSERT INTO public.forum_settings (channel_id, default_sort) VALUES ('d4430000-0000-0000-0000-0000000000f1', 'creation')
    ON CONFLICT (channel_id) DO UPDATE SET default_sort = EXCLUDED.default_sort;
DELETE FROM public.forum_settings WHERE channel_id = 'd4430000-0000-0000-0000-0000000000f2';

-- Opens a post as alice, created p_created ago with its last message p_last ago.
CREATE FUNCTION pg_temp.post(p_forum uuid, p_title text, p_created interval, p_last interval) RETURNS void
LANGUAGE plpgsql AS $fn$
DECLARE
    v_id uuid;
BEGIN
    PERFORM tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
    v_id := (public.create_forum_post(p_forum, p_title, '{}',
               jsonb_build_object('content', jsonb_build_array(jsonb_build_object('type', 'text', 'text', p_title)))) ->> 'thread_id')::uuid;
    PERFORM tests.clear_authentication();
    UPDATE public.threads SET created_at = now() - p_created, last_message_at = now() - p_last WHERE id = v_id;
END;
$fn$;
-- Names of a forum's posts as alice lists them; p_sort NULL leaves the argument out.
CREATE FUNCTION pg_temp.names(p_forum uuid, p_sort text) RETURNS text[] LANGUAGE plpgsql AS $fn$
DECLARE
    v_names text[];
BEGIN
    PERFORM tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
    IF p_sort IS NULL THEN
        SELECT array_agg(l.name ORDER BY l.ord) INTO v_names
          FROM public.list_forum_posts(p_channel_id => p_forum) WITH ORDINALITY AS l(id, channel_id, name, created_by,
               created_at, archived, locked, pinned, applied_tags, message_count, member_count, last_message_at,
               sort_at, is_member, starter, reaction_count, reacted, auto_archived, last_read_at, ord);
    ELSE
        SELECT array_agg(l.name ORDER BY l.ord) INTO v_names
          FROM public.list_forum_posts(p_channel_id => p_forum, p_sort => p_sort) WITH ORDINALITY AS l(id, channel_id,
               name, created_by, created_at, archived, locked, pinned, applied_tags, message_count, member_count,
               last_message_at, sort_at, is_member, starter, reaction_count, reacted, auto_archived, last_read_at, ord);
    END IF;
    PERFORM tests.clear_authentication();
    RETURN v_names;
END;
$fn$;

-- `older` opened first and has the latest message.
SELECT pg_temp.post('d4430000-0000-0000-0000-0000000000f1', 'older', interval '2 days', interval '1 hour');
SELECT pg_temp.post('d4430000-0000-0000-0000-0000000000f1', 'newer', interval '1 day', interval '1 day');
SELECT pg_temp.post('d4430000-0000-0000-0000-0000000000f2', 'older', interval '2 days', interval '1 hour');
SELECT pg_temp.post('d4430000-0000-0000-0000-0000000000f2', 'newer', interval '1 day', interval '1 day');

SELECT is(pg_temp.names('d4430000-0000-0000-0000-0000000000f1', NULL), ARRAY['newer', 'older'],
          'without a sort, a forum sorted by creation lists by creation');
SELECT is(pg_temp.names('d4430000-0000-0000-0000-0000000000f1', 'activity'), ARRAY['older', 'newer'],
          'a sort asked for applies over the default');
SELECT is(pg_temp.names('d4430000-0000-0000-0000-0000000000f2', NULL), ARRAY['older', 'newer'],
          'without a sort or settings, by activity');
SELECT is(pg_temp.names('d4430000-0000-0000-0000-0000000000f2', 'creation'), ARRAY['newer', 'older'],
          'and by creation when asked');
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT is((SELECT bool_and(l.sort_at = l.created_at) FROM public.list_forum_posts('d4430000-0000-0000-0000-0000000000f1') l),
          true, 'the rows carry the sort key of the default sort');
SELECT tests.clear_authentication();
SELECT ok(pg_get_function_arguments('public.list_forum_posts(uuid, text, uuid[], text, boolean, integer, timestamptz, uuid)'::regprocedure)
              LIKE '%p_sort text DEFAULT NULL::text%',
          'p_sort defaults to none');

SELECT * FROM finish();
ROLLBACK;
