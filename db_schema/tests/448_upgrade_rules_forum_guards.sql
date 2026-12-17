-- Rules after the round-3 fixes to the 1.9.10 migrations:
--   messages_insert_member  a top-level message needs SEND_MESSAGES, a thread's message what
--                           harmony_private.thread_send_permission names; channel_send_permission
--                           keeps its answer for a caller who cannot view the channel.
--   forum_post_matches      a starter older than the caller's history cutoff is read for a search
--                           only when the caller wrote it.
--   a_messages_forum_notice_delete
--                           a client deletes a forum post's notice under the thread delete rule.
--   keep_unnamed_permission_bits, set_category_permissions
--                           MANAGE_THREADS follows MANAGE_CHANNELS into a role or an allow only
--                           from a writer who may grant it.
--   trg_moderate_thread_name
--                           a new thread's name is judged as a rename is; a blocked one refuses it.
--
-- Fixture server_1: alice owns it, bob is a member, mallory is in no server. Added: members carol
-- (role Janitor448: MANAGE_MESSAGES) and dave; channels quiet448 (@everyone denied SEND_MESSAGES),
-- nothreads448 (@everyone denied SEND_MESSAGES_IN_THREADS), help448 (a forum), roles448; roles
-- Mods448 (MANAGE_ROLES, MANAGE_CHANNELS, VIEW_CHANNEL, SEND_MESSAGES) for bob, Helpers448 and
-- Helpers448b (SEND_MESSAGES). AutoMod rule Words448 blocks "forbidden448".
-- Bits: VIEW_CHANNEL 2, MANAGE_CHANNELS 4, MANAGE_ROLES 8, SEND_MESSAGES 4096,
-- SEND_MESSAGES_IN_THREADS 8192, MANAGE_MESSAGES 2097152, READ_MESSAGE_HISTORY 4194304,
-- MANAGE_THREADS 4294967296.
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(53);

INSERT INTO auth.users (id, instance_id, aud, role, email) VALUES
  ('d448a000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'carol448@test.local'),
  ('d448a000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'dave448@test.local');
INSERT INTO public.profiles (id, auth_user_id, username, display_name, is_local) VALUES
  ('d448b000-0000-0000-0000-000000000003', 'd448a000-0000-0000-0000-000000000003', 'carol448', 'Carol', true),
  ('d448b000-0000-0000-0000-000000000004', 'd448a000-0000-0000-0000-000000000004', 'dave448', 'Dave', true);
INSERT INTO public.user_servers (user_id, server_id, status) VALUES
  ('d448b000-0000-0000-0000-000000000003', '55555555-0000-0000-0000-000000000005', 'accepted'),
  ('d448b000-0000-0000-0000-000000000004', '55555555-0000-0000-0000-000000000005', 'accepted');

INSERT INTO public.channels (id, server_id, name, type) VALUES
  ('d4480000-0000-0000-0000-0000000000c1', '55555555-0000-0000-0000-000000000005', 'quiet448', 0),
  ('d4480000-0000-0000-0000-0000000000c2', '55555555-0000-0000-0000-000000000005', 'nothreads448', 0),
  ('d4480000-0000-0000-0000-0000000000c3', '55555555-0000-0000-0000-000000000005', 'help448', 15),
  ('d4480000-0000-0000-0000-0000000000c5', '55555555-0000-0000-0000-000000000005', 'roles448', 0);

INSERT INTO public.server_roles (id, server_id, name, position, permissions) VALUES
  ('d4480000-0000-0000-0000-0000000000a1', '55555555-0000-0000-0000-000000000005', 'Janitor448', 2, 2097152),
  ('d4480000-0000-0000-0000-0000000000a2', '55555555-0000-0000-0000-000000000005', 'Mods448', 5, 8 | 4 | 2 | 4096),
  ('d4480000-0000-0000-0000-0000000000a3', '55555555-0000-0000-0000-000000000005', 'Helpers448', 1, 4096),
  ('d4480000-0000-0000-0000-0000000000a4', '55555555-0000-0000-0000-000000000005', 'Helpers448b', 1, 4096);
INSERT INTO public.user_roles (user_id, role_id, server_id) VALUES
  ('d448b000-0000-0000-0000-000000000003', 'd4480000-0000-0000-0000-0000000000a1', '55555555-0000-0000-0000-000000000005'),
  ('22222222-0000-0000-0000-000000000002', 'd4480000-0000-0000-0000-0000000000a2', '55555555-0000-0000-0000-000000000005');

INSERT INTO public.channel_permission_overrides (channel_id, target_type, role_id, allow_permissions, deny_permissions)
SELECT x.channel_id, 'role', r.id, 0, x.deny
  FROM public.server_roles r,
       (VALUES ('d4480000-0000-0000-0000-0000000000c1'::uuid, 4096::bigint),
               ('d4480000-0000-0000-0000-0000000000c2', 8192)) x(channel_id, deny)
 WHERE r.server_id = '55555555-0000-0000-0000-000000000005' AND r.is_default;

-- Messages and threads written as the service.
INSERT INTO public.messages (id, channel_id, user_id, content) VALUES
  ('d4480000-0000-0000-0000-0000000000e1', 'd4480000-0000-0000-0000-0000000000c2', '11111111-0000-0000-0000-000000000001', '[{"type":"text","text":"root"}]'),
  ('d4480000-0000-0000-0000-0000000000e2', '66666666-0000-0000-0000-000000000006', '11111111-0000-0000-0000-000000000001', '[{"type":"text","text":"locked root"}]'),
  ('d4480000-0000-0000-0000-0000000000e3', '66666666-0000-0000-0000-000000000006', '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"bob root"}]'),
  ('d4480000-0000-0000-0000-0000000000e4', '66666666-0000-0000-0000-000000000006', '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"bob root two"}]');
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by, locked) VALUES
  ('d4480000-0000-0000-0000-0000000000f1', 'd4480000-0000-0000-0000-0000000000c2', 'd4480000-0000-0000-0000-0000000000e1', 'no replies', '11111111-0000-0000-0000-000000000001', false),
  ('d4480000-0000-0000-0000-0000000000f2', '66666666-0000-0000-0000-000000000006', 'd4480000-0000-0000-0000-0000000000e2', 'locked', '11111111-0000-0000-0000-000000000001', true);

CREATE TEMP TABLE t448 (k text PRIMARY KEY, v jsonb);
GRANT ALL ON t448 TO authenticated, service_role;
CREATE FUNCTION pg_temp.v(p_key text) RETURNS uuid LANGUAGE sql STABLE AS $fn$
  SELECT (v ->> 'thread_id')::uuid FROM t448 WHERE k = p_key
$fn$;
CREATE FUNCTION pg_temp.post(p_key text, p_title text, p_text text) RETURNS jsonb LANGUAGE sql AS $fn$
  INSERT INTO t448
  SELECT p_key, public.create_forum_post('d4480000-0000-0000-0000-0000000000c3', p_title, '{}',
             jsonb_build_object('content', jsonb_build_array(jsonb_build_object('type', 'text', 'text', p_text))))
  RETURNING v
$fn$;
CREATE FUNCTION pg_temp.notice(p_thread uuid) RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER AS $fn$
  SELECT t.parent_message_id FROM public.threads t WHERE t.id = p_thread
$fn$;
CREATE FUNCTION pg_temp.posts(p_query text) RETURNS integer LANGUAGE sql STABLE AS $fn$
  SELECT count(*)::integer FROM public.list_forum_posts('d4480000-0000-0000-0000-0000000000c3', NULL, NULL, p_query)
$fn$;
CREATE FUNCTION pg_temp.role_bits(p_role uuid) RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER AS $fn$
  SELECT permissions FROM public.server_roles WHERE id = p_role
$fn$;
CREATE FUNCTION pg_temp.override(p_channel uuid, p_role uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER AS $fn$
  SELECT COALESCE((SELECT o.allow_permissions || '/' || o.deny_permissions FROM public.channel_permission_overrides o
                    WHERE o.channel_id = p_channel AND o.role_id = p_role), 'none')
$fn$;
CREATE FUNCTION pg_temp.template(p_category uuid, p_role uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER AS $fn$
  SELECT COALESCE((SELECT o.allow_permissions || '/' || o.deny_permissions FROM public.channel_category_permission_overrides o
                    WHERE o.category_id = p_category AND o.role_id = p_role), 'none')
$fn$;
CREATE FUNCTION pg_temp.events(p_user uuid, p_type text) RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER AS $fn$
  SELECT COALESCE(sum(e.hits), 0)::integer FROM public.automod_events e
   WHERE e.user_id = p_user AND e.rule_name = 'Words448' AND e.event_type = p_type
$fn$;
-- A thread a service write opens off bob's message in #general: 'ok', or the error's SQLSTATE and text.
CREATE FUNCTION pg_temp.service_thread(p_name text) RETURNS text LANGUAGE plpgsql AS $fn$
BEGIN
  INSERT INTO public.threads (channel_id, parent_message_id, name, created_by)
  VALUES ('66666666-0000-0000-0000-000000000006', 'd4480000-0000-0000-0000-0000000000e4', p_name, NULL);
  RETURN 'ok';
EXCEPTION WHEN OTHERS THEN
  RETURN SQLSTATE || ' ' || SQLERRM;
END $fn$;
-- Rows a client's delete of a message removed.
CREATE FUNCTION pg_temp.delete_message(p_id uuid) RETURNS integer LANGUAGE plpgsql AS $fn$
DECLARE n integer;
BEGIN
  DELETE FROM public.messages WHERE id = p_id;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $fn$;
GRANT EXECUTE ON FUNCTION pg_temp.v(text), pg_temp.post(text, text, text), pg_temp.notice(uuid), pg_temp.posts(text),
                          pg_temp.delete_message(uuid), pg_temp.service_thread(text),
                          pg_temp.role_bits(uuid), pg_temp.override(uuid, uuid), pg_temp.template(uuid, uuid),
                          pg_temp.events(uuid, text)
   TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- messages_insert_member
-- ---------------------------------------------------------------------------

SELECT ok((SELECT with_check FROM pg_policies
            WHERE schemaname = 'public' AND tablename = 'messages' AND policyname = 'messages_insert_member')
          ~ 'CASE\s+WHEN \(thread_id IS NULL\) THEN ''SEND_MESSAGES''::text\s+ELSE harmony_private\.thread_send_permission',
          'the insert policy names SEND_MESSAGES for a top-level message without a function call');

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT lives_ok(
    $q$INSERT INTO public.messages (channel_id, user_id, content) VALUES ('66666666-0000-0000-0000-000000000006',
       '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"top level"}]')$q$,
    'a member sends a top-level message');
SELECT throws_ok(
    $q$INSERT INTO public.messages (channel_id, user_id, content) VALUES ('d4480000-0000-0000-0000-0000000000c1',
       '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"quiet"}]')$q$,
    '42501', NULL, 'not where SEND_MESSAGES is denied');
SELECT lives_ok(
    $q$INSERT INTO public.messages (channel_id, user_id, content) VALUES ('d4480000-0000-0000-0000-0000000000c2',
       '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"top level here"}]')$q$,
    'a top-level message needs no SEND_MESSAGES_IN_THREADS');
SELECT throws_ok(
    $q$INSERT INTO public.messages (channel_id, thread_id, user_id, content) VALUES ('d4480000-0000-0000-0000-0000000000c2',
       'd4480000-0000-0000-0000-0000000000f1', '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"reply"}]')$q$,
    '42501', NULL, 'a reply needs SEND_MESSAGES_IN_THREADS');
SELECT throws_ok(
    $q$INSERT INTO public.messages (channel_id, thread_id, user_id, content) VALUES ('66666666-0000-0000-0000-000000000006',
       'd4480000-0000-0000-0000-0000000000f2', '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"locked reply"}]')$q$,
    '42501', NULL, 'a reply in a locked thread needs MANAGE_THREADS');
SELECT throws_ok(
    $q$INSERT INTO public.messages (channel_id, thread_id, user_id, content) VALUES ('66666666-0000-0000-0000-000000000006',
       'd4480000-0000-0000-0000-0000000000f1', '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"wrong channel"}]')$q$,
    '42501', NULL, 'a reply names its thread''s channel');
SELECT is(public.channel_send_permission('d4480000-0000-0000-0000-0000000000f2', '22222222-0000-0000-0000-000000000002'),
          'MANAGE_THREADS', 'channel_send_permission names MANAGE_THREADS for a locked thread');
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok(
    $q$INSERT INTO public.messages (channel_id, thread_id, user_id, content) VALUES ('66666666-0000-0000-0000-000000000006',
       'd4480000-0000-0000-0000-0000000000f2', '11111111-0000-0000-0000-000000000001', '[{"type":"text","text":"owner reply"}]')$q$,
    'the owner replies in the locked thread');
SELECT tests.authenticate_as('cccccccc-0000-0000-0000-000000000003');
SELECT is(public.channel_send_permission('d4480000-0000-0000-0000-0000000000f2', '33333333-0000-0000-0000-000000000003'),
          'SEND_MESSAGES_IN_THREADS', 'a caller who cannot view the channel hears what an unknown thread needs');
SELECT tests.clear_authentication();

-- ---------------------------------------------------------------------------
-- Forum search under a history cutoff
-- ---------------------------------------------------------------------------

UPDATE public.server_roles SET permissions = permissions & ~4194304::bigint
 WHERE server_id = '55555555-0000-0000-0000-000000000005' AND is_default;

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT pg_temp.post('secret', 'Deploy notes', 'staging password is hunter2') IS NOT NULL;
SELECT tests.authenticate_as('d448a000-0000-0000-0000-000000000004');
SELECT pg_temp.post('own', 'Fruit', 'kiwi basket') IS NOT NULL;
SELECT tests.clear_authentication();
UPDATE public.messages SET created_at = now() - interval '1 day' WHERE thread_id IN (pg_temp.v('secret'), pg_temp.v('own'));
UPDATE public.threads SET created_at = now() - interval '1 day' WHERE id IN (pg_temp.v('secret'), pg_temp.v('own'));
UPDATE public.forum_post_search SET starter_at = now() - interval '1 day' WHERE thread_id IN (pg_temp.v('secret'), pg_temp.v('own'));

SELECT tests.authenticate_as('d448a000-0000-0000-0000-000000000004');
INSERT INTO public.messages (channel_id, thread_id, user_id, content) VALUES ('d4480000-0000-0000-0000-0000000000c3',
    pg_temp.v('secret'), 'd448b000-0000-0000-0000-000000000004', '[{"type":"text","text":"hunter2 hunter3 zzzz"}]');
SELECT is((SELECT count(*)::integer FROM public.messages WHERE thread_id = pg_temp.v('secret')), 1,
          'dave reads his reply of the post and not its starter');
SELECT is(pg_temp.posts('hunter2'), 0, 'a word of the hidden starter and his reply finds no post');
SELECT is(pg_temp.posts('r2'), 0, 'nor does a query shorter than a trigram');
SELECT is(pg_temp.posts('hunter3'), 0, 'a word of his reply alone finds none');
SELECT is(pg_temp.posts('deploy'), 1, 'a word of the title finds the post');
SELECT is(pg_temp.posts('kiwi'), 1, 'a starter older than the cutoff that he wrote is his to search');
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT is(pg_temp.posts('hunter2'), 1, 'the owner, reading the whole history, finds the post by its starter');
SELECT tests.clear_authentication();

UPDATE public.server_roles SET permissions = permissions | 4194304::bigint
 WHERE server_id = '55555555-0000-0000-0000-000000000005' AND is_default;

-- ---------------------------------------------------------------------------
-- A forum post's notice
-- ---------------------------------------------------------------------------

INSERT INTO public.server_roles (id, server_id, name, position, permissions) VALUES
  ('d4480000-0000-0000-0000-0000000000a5', '55555555-0000-0000-0000-000000000005', 'Threads448', 2, 2097152 | 4294967296);

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT pg_temp.post('replied', 'Bob post', 'hello') IS NOT NULL;
SELECT pg_temp.post('owned', 'Bob again', 'hello again') IS NOT NULL;
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
INSERT INTO public.messages (channel_id, thread_id, user_id, content) VALUES
  ('d4480000-0000-0000-0000-0000000000c3', pg_temp.v('replied'), '11111111-0000-0000-0000-000000000001', '[{"type":"text","text":"a reply"}]'),
  ('d4480000-0000-0000-0000-0000000000c3', pg_temp.v('owned'), '11111111-0000-0000-0000-000000000001', '[{"type":"text","text":"another reply"}]');
SELECT tests.authenticate_as('d448a000-0000-0000-0000-000000000003');
SELECT pg_temp.post('alone', 'Carol alone', 'only mine') IS NOT NULL;
SELECT tests.clear_authentication();
SELECT set_config('t448.notice', pg_temp.notice(pg_temp.v('replied'))::text, true) IS NOT NULL;

SELECT tests.authenticate_as('d448a000-0000-0000-0000-000000000003');
SELECT throws_ok(
    $q$DELETE FROM public.messages WHERE id = current_setting('t448.notice')::uuid$q$,
    '42501', NULL, 'Manage Messages does not delete a post through its notice');
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(pg_temp.delete_message(current_setting('t448.notice')::uuid), 0, 'nor does its creator, who manages no messages');
SELECT tests.clear_authentication();
SELECT is((SELECT count(*)::integer FROM public.threads WHERE id = pg_temp.v('replied')), 1, 'the post stays');
SELECT is((SELECT count(*)::integer FROM public.messages WHERE thread_id = pg_temp.v('replied')), 2, 'with both messages');

SELECT tests.authenticate_as('d448a000-0000-0000-0000-000000000003');
SELECT lives_ok(
    $q$DELETE FROM public.messages WHERE id = pg_temp.notice(pg_temp.v('alone'))$q$,
    'a post''s creator with Manage Messages deletes it through its notice while it holds only theirs');
SELECT tests.clear_authentication();
INSERT INTO public.user_roles (user_id, role_id, server_id) VALUES
  ('d448b000-0000-0000-0000-000000000004', 'd4480000-0000-0000-0000-0000000000a5', '55555555-0000-0000-0000-000000000005');
SELECT tests.authenticate_as('d448a000-0000-0000-0000-000000000004');
SELECT lives_ok(
    $q$DELETE FROM public.messages WHERE id = current_setting('t448.notice')::uuid$q$,
    'Manage Threads deletes a post through its notice');
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok(
    $q$DELETE FROM public.messages WHERE id = pg_temp.notice(pg_temp.v('owned'))$q$,
    'so does the owner');
SELECT tests.clear_authentication();
DELETE FROM public.user_roles WHERE role_id = 'd4480000-0000-0000-0000-0000000000a5';
SELECT is((SELECT count(*)::integer FROM public.threads WHERE id IN (pg_temp.v('replied'), pg_temp.v('owned'), pg_temp.v('alone'))), 0,
          'the three posts are gone');

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT set_config('t448.standalone', public.create_channel_thread('66666666-0000-0000-0000-000000000006', 'standalone448', 1440)::text, true) IS NOT NULL;
SELECT tests.authenticate_as('d448a000-0000-0000-0000-000000000003');
SELECT is(pg_temp.delete_message(pg_temp.notice(current_setting('t448.standalone')::uuid)), 1,
          'outside a forum Manage Messages deletes a thread''s notice as before');
SELECT tests.clear_authentication();

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT pg_temp.post('moderated', 'Mod post', 'to be deleted') IS NOT NULL;
SELECT lives_ok($q$DELETE FROM public.threads WHERE id = pg_temp.v('moderated')$q$,
                'a post deleted as a thread takes its notice');
SELECT tests.clear_authentication();
SELECT is((SELECT count(*)::integer FROM public.messages
            WHERE metadata ->> 'thread_id' = pg_temp.v('moderated')::text OR thread_id = pg_temp.v('moderated')), 0,
          'notice and starter go with it');

-- ---------------------------------------------------------------------------
-- MANAGE_THREADS following MANAGE_CHANNELS
-- ---------------------------------------------------------------------------

INSERT INTO public.channel_categories (id, server_id, name, "order") VALUES
  ('d4480000-0000-0000-0000-0000000000b1', '55555555-0000-0000-0000-000000000005', 'Cat 448', 41);

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT lives_ok(
    $q$UPDATE public.server_roles SET permissions = 4096 | 4 WHERE id = 'd4480000-0000-0000-0000-0000000000a3'$q$,
    'a 1.9.9 app of a manager without MANAGE_THREADS grants MANAGE_CHANNELS to a role');
SELECT is(pg_temp.role_bits('d4480000-0000-0000-0000-0000000000a3'), 4100::bigint, 'which takes no MANAGE_THREADS');
SELECT lives_ok(
    $q$INSERT INTO public.channel_permission_overrides (channel_id, target_type, role_id, allow_permissions, deny_permissions)
       VALUES ('d4480000-0000-0000-0000-0000000000c5', 'role', 'd4480000-0000-0000-0000-0000000000a3', 4, 0)$q$,
    'and in a channel override');
SELECT is(pg_temp.override('d4480000-0000-0000-0000-0000000000c5', 'd4480000-0000-0000-0000-0000000000a3'), '4/0',
          'which allows no MANAGE_THREADS');
SELECT lives_ok(
    $q$SELECT public.set_category_permissions('d4480000-0000-0000-0000-0000000000b1', '[
         {"target_type": "role", "role_id": "d4480000-0000-0000-0000-0000000000a3", "allow_permissions": "4", "deny_permissions": "0"}]'::jsonb)$q$,
    'and in a category template');
SELECT is(pg_temp.template('d4480000-0000-0000-0000-0000000000b1', 'd4480000-0000-0000-0000-0000000000a3'), '4/0',
          'which allows no MANAGE_THREADS');
UPDATE public.server_roles SET permissions = 4096 WHERE id = 'd4480000-0000-0000-0000-0000000000a3';
SELECT is(pg_temp.role_bits('d4480000-0000-0000-0000-0000000000a3'), 4096::bigint, 'removing MANAGE_CHANNELS leaves the role as sent');

SELECT set_config('request.headers', '{"prefer": "harmony-permission-bits=8589934591"}', true) IS NOT NULL;
SELECT throws_ok(
    $q$UPDATE public.server_roles SET permissions = 4096 | 4 | 4294967296 WHERE id = 'd4480000-0000-0000-0000-0000000000a3'$q$,
    '42501', 'Cannot grant MANAGE_THREADS without holding it', 'a 1.9.10 app naming MANAGE_THREADS cannot grant it');
UPDATE public.server_roles SET permissions = 4096 | 4 WHERE id = 'd4480000-0000-0000-0000-0000000000a3';
SELECT is(pg_temp.role_bits('d4480000-0000-0000-0000-0000000000a3'), 4100::bigint, 'and grants MANAGE_CHANNELS alone');
UPDATE public.channel_permission_overrides SET allow_permissions = 4 | 4096
 WHERE channel_id = 'd4480000-0000-0000-0000-0000000000c5' AND role_id = 'd4480000-0000-0000-0000-0000000000a3';
SELECT is(pg_temp.override('d4480000-0000-0000-0000-0000000000c5', 'd4480000-0000-0000-0000-0000000000a3'), '4100/0',
          'in an override too');
SELECT public.set_category_permissions('d4480000-0000-0000-0000-0000000000b1', '[
  {"target_type": "role", "role_id": "d4480000-0000-0000-0000-0000000000a4", "allow_permissions": "4", "deny_permissions": "0"}]'::jsonb) IS NOT NULL;
SELECT is(pg_temp.template('d4480000-0000-0000-0000-0000000000b1', 'd4480000-0000-0000-0000-0000000000a4'), '4/0',
          'and in a template');
SELECT set_config('request.headers', '', true) IS NOT NULL;

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
UPDATE public.server_roles SET permissions = 4096 | 4 WHERE id = 'd4480000-0000-0000-0000-0000000000a4';
SELECT is(pg_temp.role_bits('d4480000-0000-0000-0000-0000000000a4'), 4100::bigint | 4294967296,
          'from the owner MANAGE_THREADS follows MANAGE_CHANNELS');
SELECT tests.clear_authentication();
UPDATE public.server_roles SET permissions = 8 | 4 | 2 | 4096 | 4294967296 WHERE id = 'd4480000-0000-0000-0000-0000000000a2';
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
UPDATE public.server_roles SET permissions = 4096 WHERE id = 'd4480000-0000-0000-0000-0000000000a3';
UPDATE public.server_roles SET permissions = 4096 | 4 WHERE id = 'd4480000-0000-0000-0000-0000000000a3';
SELECT is(pg_temp.role_bits('d4480000-0000-0000-0000-0000000000a3'), 4100::bigint | 4294967296,
          'and from a manager holding MANAGE_THREADS, in a role');
INSERT INTO public.channel_permission_overrides (channel_id, target_type, role_id, allow_permissions, deny_permissions)
VALUES ('d4480000-0000-0000-0000-0000000000c5', 'role', 'd4480000-0000-0000-0000-0000000000a4', 4, 0);
SELECT is(pg_temp.override('d4480000-0000-0000-0000-0000000000c5', 'd4480000-0000-0000-0000-0000000000a4'),
          (4 | 4294967296)::text || '/0', 'and in an override');
SELECT tests.clear_authentication();

-- ---------------------------------------------------------------------------
-- AutoMod on a new thread's name
-- ---------------------------------------------------------------------------

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT public.update_server_automod_settings('55555555-0000-0000-0000-000000000005',
    '{"enabled": true, "exempt_bots": false}'::jsonb) IS NOT NULL;
SELECT public.upsert_server_automod_rule('55555555-0000-0000-0000-000000000005',
    '{"name": "Words448", "rule_type": "keyword", "config": {"keywords": ["forbidden448"]},
      "actions": {"block": true, "block_message": "Not here."}}'::jsonb) IS NOT NULL;

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT throws_ok(
    $q$SELECT public.create_thread('d4480000-0000-0000-0000-0000000000e3', 'forbidden448 title', 1440)$q$,
    'P0001', 'AUTOMOD_BLOCKED:keyword', 'a thread off a message with a blocked name is refused');
SELECT throws_ok(
    $q$SELECT public.create_channel_thread('66666666-0000-0000-0000-000000000006', 'forbidden448 standalone', 1440)$q$,
    'P0001', 'AUTOMOD_BLOCKED:keyword', 'a standalone thread with a blocked name is refused');
SELECT throws_ok(
    $q$INSERT INTO public.threads (channel_id, parent_message_id, name, created_by)
       VALUES ('66666666-0000-0000-0000-000000000006', 'd4480000-0000-0000-0000-0000000000e4', 'forbidden448 raw',
               '22222222-0000-0000-0000-000000000002')$q$,
    'P0001', 'AUTOMOD_BLOCKED:keyword', 'so is a client''s own insert');
SELECT tests.clear_authentication();
SELECT is((SELECT count(*)::integer FROM public.threads WHERE name LIKE 'forbidden448%')
          + (SELECT count(*)::integer FROM public.messages WHERE metadata ->> 'thread_name' LIKE 'forbidden448%'), 0,
          'no thread and no notice carry the name');

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT set_config('t448.clean', public.create_channel_thread('66666666-0000-0000-0000-000000000006', 'clean448', 1440)::text, true) IS NOT NULL;
UPDATE public.threads SET name = 'forbidden448 rename' WHERE id = current_setting('t448.clean')::uuid;
SELECT is((SELECT name FROM public.threads WHERE id = current_setting('t448.clean')::uuid), 'clean448',
          'a blocked rename keeps the old name');
SELECT is(pg_temp.events('22222222-0000-0000-0000-000000000002', 'edit'), 1, 'and leaves one event');
UPDATE public.threads SET name = 'clean448' WHERE id = current_setting('t448.clean')::uuid;
SELECT is(pg_temp.events('22222222-0000-0000-0000-000000000002', 'edit'), 1, 'a rename to the same name is not judged');
SELECT tests.clear_authentication();

SELECT set_config('request.headers', '{"x-harmony-actor": "22222222-0000-0000-0000-000000000002"}', true) IS NOT NULL;
SET LOCAL ROLE service_role;
INSERT INTO t448 SELECT 'svc-actor', to_jsonb(pg_temp.service_thread('forbidden448 remote'));
RESET ROLE;
SELECT set_config('request.headers', '', true) IS NOT NULL;
SET LOCAL ROLE service_role;
INSERT INTO t448 SELECT 'svc-none', to_jsonb(pg_temp.service_thread('forbidden448 service'));
RESET ROLE;
SELECT is((SELECT v #>> '{}' FROM t448 WHERE k = 'svc-actor'), 'P0001 AUTOMOD_BLOCKED:keyword',
          'a service write naming an actor is judged as that actor''s');
SELECT is((SELECT v #>> '{}' FROM t448 WHERE k = 'svc-none'), 'ok', 'a service write naming none is not');

SELECT tests.authenticate_as('d448a000-0000-0000-0000-000000000004');
SELECT is((pg_temp.post('blockedpost', 'forbidden448 post', 'clean body') -> 'thread_id'), 'null'::jsonb,
          'a forum post with a blocked title is refused with its starter');
SELECT tests.clear_authentication();
SELECT is(pg_temp.events('d448b000-0000-0000-0000-000000000004', 'message') * 10
          + pg_temp.events('d448b000-0000-0000-0000-000000000004', 'edit'), 10,
          'and judged once, as its starter');

SELECT * FROM finish();
ROLLBACK;
