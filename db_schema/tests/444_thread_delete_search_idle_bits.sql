-- Second review round of 1.9.10: who deletes a thread (threads_delete_authorized), a nested
-- thread's delete, a deleted forum tag's cascade, the forum search (forum_post_search,
-- list_forum_posts), stubs and bot starters in the list, channel_send_permission, permission bits
-- written by clients (keep_unnamed_permission_bits, assert_grantable_bits), the idle sweep
-- (auto_archive_threads), and AutoMod on bot thread titles (bot_create_thread, bot_update_thread).
--
-- Fixture server_1: alice owns it, bob is a member, mallory is not. Added: carol, a member holding
-- MANAGE_THREADS by the role 'Thread mods'; forums f1 to f4; a copy server c0 of host.test; a
-- private bot (Helper444) installed on server_1 and a bridge bot pairing #general.
--
-- queue_federation_job is replaced for the transaction with a recorder into tests.fed_jobs.
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(73);

CREATE TABLE tests.fed_jobs (seq bigserial, name text, data jsonb);
CREATE OR REPLACE FUNCTION public.queue_federation_job(
    p_job_name text, p_job_data jsonb, p_priority integer DEFAULT 5,
    p_retry_limit integer DEFAULT 5, p_expire_in_seconds integer DEFAULT 3600)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp
AS $fn$
BEGIN
  INSERT INTO tests.fed_jobs (name, data) VALUES (p_job_name, p_job_data);
  RETURN gen_random_uuid();
END;
$fn$;

CREATE TEMP TABLE t444 (k text PRIMARY KEY, v uuid);
GRANT ALL ON t444 TO authenticated, service_role;

CREATE FUNCTION pg_temp.v(p_key text) RETURNS uuid LANGUAGE sql STABLE AS $fn$
  SELECT v FROM t444 WHERE k = p_key
$fn$;
CREATE FUNCTION pg_temp.keep(p_key text, p_value uuid) RETURNS uuid LANGUAGE sql AS $fn$
  INSERT INTO t444 VALUES (p_key, p_value) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v RETURNING v
$fn$;
CREATE FUNCTION pg_temp.text(p_text text) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $fn$
  SELECT jsonb_build_array(jsonb_build_object('type', 'text', 'text', p_text))
$fn$;
-- Rows a DELETE of the thread removed, as the caller.
CREATE FUNCTION pg_temp.deleted(p_thread uuid) RETURNS integer LANGUAGE plpgsql AS $fn$
DECLARE n integer;
BEGIN
  DELETE FROM public.threads WHERE id = p_thread;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $fn$;
-- Opens a forum post as the caller; keeps its thread under p_key and its starter under p_key || '.m'.
CREATE FUNCTION pg_temp.post(p_key text, p_forum uuid, p_title text, p_text text, p_tags uuid[] DEFAULT '{}')
RETURNS uuid LANGUAGE plpgsql AS $fn$
DECLARE r jsonb;
BEGIN
  r := public.create_forum_post(p_forum, p_title, p_tags, jsonb_build_object('content', pg_temp.text(p_text)));
  PERFORM pg_temp.keep(p_key || '.m', (r -> 'message' ->> 'id')::uuid);
  RETURN pg_temp.keep(p_key, (r ->> 'thread_id')::uuid);
END $fn$;
-- Titles list_forum_posts finds in forum f3 for p_query, in order.
CREATE FUNCTION pg_temp.found(p_query text) RETURNS text[] LANGUAGE sql AS $fn$
  SELECT COALESCE(array_agg(p.name ORDER BY p.name), '{}')
    FROM public.list_forum_posts('e4440000-0000-0000-0000-0000000000f3', NULL, NULL, p_query) p
$fn$;
GRANT EXECUTE ON FUNCTION pg_temp.v(text), pg_temp.keep(text, uuid), pg_temp.text(text), pg_temp.deleted(uuid),
                          pg_temp.post(text, uuid, text, text, uuid[]), pg_temp.found(text)
   TO authenticated, service_role;

UPDATE public.server_automod_settings SET enabled = false WHERE server_id = '55555555-0000-0000-0000-000000000005';

INSERT INTO auth.users (id, instance_id, aud, role, email) VALUES
  ('e444a000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'carol444@test.local');
INSERT INTO public.profiles (id, auth_user_id, username, display_name, is_local) VALUES
  ('e444b000-0000-0000-0000-000000000003', 'e444a000-0000-0000-0000-000000000003', 'carol444', 'Carol', true);
INSERT INTO public.user_servers (user_id, server_id, status) VALUES
  ('e444b000-0000-0000-0000-000000000003', '55555555-0000-0000-0000-000000000005', 'accepted');
INSERT INTO public.server_roles (id, server_id, name, position, permissions) VALUES
  ('e4440000-0000-0000-0000-0000000000a9', '55555555-0000-0000-0000-000000000005', 'Thread mods', 5, 4294967296);
INSERT INTO public.user_roles (user_id, role_id, server_id) VALUES
  ('e444b000-0000-0000-0000-000000000003', 'e4440000-0000-0000-0000-0000000000a9', '55555555-0000-0000-0000-000000000005');

INSERT INTO public.channels (id, server_id, name, type) VALUES
  ('e4440000-0000-0000-0000-0000000000f1', '55555555-0000-0000-0000-000000000005', 'f1', 15),
  ('e4440000-0000-0000-0000-0000000000f2', '55555555-0000-0000-0000-000000000005', 'f2', 15),
  ('e4440000-0000-0000-0000-0000000000f3', '55555555-0000-0000-0000-000000000005', 'f3', 15),
  ('e4440000-0000-0000-0000-0000000000f4', '55555555-0000-0000-0000-000000000005', 'f4', 15),
  ('e4440000-0000-0000-0000-0000000000d1', '55555555-0000-0000-0000-000000000005', 'staff', 0);

INSERT INTO public.messages (id, channel_id, user_id, content) VALUES
  ('e4440000-0000-0000-0000-000000000a00', '66666666-0000-0000-0000-000000000006', '22222222-0000-0000-0000-000000000002', pg_temp.text('a')),
  ('e4440000-0000-0000-0000-000000000b00', '66666666-0000-0000-0000-000000000006', '22222222-0000-0000-0000-000000000002', pg_temp.text('b')),
  ('e4440000-0000-0000-0000-000000000c00', '66666666-0000-0000-0000-000000000006', '22222222-0000-0000-0000-000000000002', pg_temp.text('c')),
  ('e4440000-0000-0000-0000-000000000e00', '66666666-0000-0000-0000-000000000006', '22222222-0000-0000-0000-000000000002', pg_temp.text('e'));

-- ---------------------------------------------------------------------------
-- Deleting a thread.
-- ---------------------------------------------------------------------------
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT pg_temp.keep('a', public.create_thread('e4440000-0000-0000-0000-000000000a00', 'Shared', 1440));
INSERT INTO public.messages (id, channel_id, thread_id, user_id, content) VALUES
  ('e4440000-0000-0000-0000-000000000a01', '66666666-0000-0000-0000-000000000006', pg_temp.v('a'),
   '22222222-0000-0000-0000-000000000002', pg_temp.text('mine'));
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
INSERT INTO public.messages (id, channel_id, thread_id, user_id, content) VALUES
  ('e4440000-0000-0000-0000-000000000a02', '66666666-0000-0000-0000-000000000006', pg_temp.v('a'),
   '11111111-0000-0000-0000-000000000001', pg_temp.text('a reply of alice'));
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(pg_temp.deleted(pg_temp.v('a')), 0, 'the author deletes no thread that holds another member''s reply');
SELECT tests.clear_authentication();
SELECT is((SELECT count(*)::int FROM public.messages WHERE thread_id = pg_temp.v('a')), 2,
          'the thread stays with both replies');
SELECT tests.authenticate_as('e444a000-0000-0000-0000-000000000003');
SELECT is(pg_temp.deleted(pg_temp.v('a')), 1, 'MANAGE_THREADS deletes it');
SELECT tests.clear_authentication();
SELECT is((SELECT count(*)::int FROM public.messages
            WHERE id IN ('e4440000-0000-0000-0000-000000000a01', 'e4440000-0000-0000-0000-000000000a02')),
          0, 'its replies go with it');

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT pg_temp.keep('b', public.create_thread('e4440000-0000-0000-0000-000000000b00', 'Own', 1440));
INSERT INTO public.messages (channel_id, thread_id, user_id, content) VALUES
  ('66666666-0000-0000-0000-000000000006', pg_temp.v('b'), '22222222-0000-0000-0000-000000000002', pg_temp.text('mine')),
  ('66666666-0000-0000-0000-000000000006', pg_temp.v('b'), '22222222-0000-0000-0000-000000000002', pg_temp.text('mine too'));
SELECT tests.clear_authentication();
UPDATE public.threads SET locked = true WHERE id = pg_temp.v('b');
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(pg_temp.deleted(pg_temp.v('b')), 0, 'the author deletes no locked thread');
SELECT tests.clear_authentication();
UPDATE public.threads SET locked = false WHERE id = pg_temp.v('b');
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(pg_temp.deleted(pg_temp.v('b')), 1, 'the author deletes an unlocked thread of their own messages');

SELECT pg_temp.keep('c', public.create_thread('e4440000-0000-0000-0000-000000000c00', 'Asked', 1440));
SELECT tests.authenticate_as('e444a000-0000-0000-0000-000000000003');
INSERT INTO public.messages (channel_id, thread_id, user_id, content) VALUES
  ('66666666-0000-0000-0000-000000000006', pg_temp.v('c'), 'e444b000-0000-0000-0000-000000000003', pg_temp.text('carol answers'));
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT is(pg_temp.deleted(pg_temp.v('c')), 1, 'the server''s owner deletes any thread');

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT pg_temp.post('d', 'e4440000-0000-0000-0000-0000000000f1', 'Bob asks', 'a question');
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
INSERT INTO public.messages (channel_id, thread_id, user_id, content) VALUES
  ('e4440000-0000-0000-0000-0000000000f1', pg_temp.v('d'), '11111111-0000-0000-0000-000000000001', pg_temp.text('an answer'));
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(pg_temp.deleted(pg_temp.v('d')), 0, 'nor a forum post that holds another member''s reply');
SELECT tests.clear_authentication();

-- A thread started from a message of the deleted thread goes with that message, outside the
-- deleted thread's quiet delete.
UPDATE public.servers SET federation_enabled = true WHERE id = '55555555-0000-0000-0000-000000000005';
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT pg_temp.keep('e', public.create_thread('e4440000-0000-0000-0000-000000000e00', 'Outer', 1440));
INSERT INTO public.messages (id, channel_id, thread_id, user_id, content) VALUES
  ('e4440000-0000-0000-0000-000000000e01', '66666666-0000-0000-0000-000000000006', pg_temp.v('e'),
   '22222222-0000-0000-0000-000000000002', pg_temp.text('a reply that starts a thread'));
SELECT tests.clear_authentication();
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by) VALUES
  ('e4440000-0000-0000-0000-000000000e02', '66666666-0000-0000-0000-000000000006',
   'e4440000-0000-0000-0000-000000000e01', 'Inner', '11111111-0000-0000-0000-000000000001');
INSERT INTO public.messages (id, channel_id, thread_id, user_id, content) VALUES
  ('e4440000-0000-0000-0000-000000000e03', '66666666-0000-0000-0000-000000000006', 'e4440000-0000-0000-0000-000000000e02',
   '11111111-0000-0000-0000-000000000001', pg_temp.text('inner reply'));
DELETE FROM realtime.messages;
DELETE FROM tests.fed_jobs;
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(pg_temp.deleted(pg_temp.v('e')), 1, 'the author deletes a thread another thread starts in');
SELECT tests.clear_authentication();
SELECT is((SELECT count(*)::int FROM public.threads WHERE id = 'e4440000-0000-0000-0000-000000000e02'), 0,
          'that thread goes with its parent message');
SELECT is((SELECT thread_id FROM public.messages WHERE id = 'e4440000-0000-0000-0000-000000000e03'), NULL::uuid,
          'its reply stays in the channel');
SELECT is((SELECT count(*)::int FROM tests.fed_jobs
            WHERE name = 'federate-thread' AND data ->> 'type' = 'delete'
              AND data ->> 'thread_id' = 'e4440000-0000-0000-0000-000000000e02'
              AND (data ->> 'keeps_messages')::boolean),
          1, 'its Delete is queued, keeping its messages');
SELECT is((SELECT count(*)::int FROM realtime.messages
            WHERE payload ->> 'type' = 'thread:delete'
              AND payload -> 'old' ->> 'id' = 'e4440000-0000-0000-0000-000000000e02'),
          1, 'thread:delete is broadcast for it');
SELECT ok(EXISTS (SELECT 1 FROM realtime.messages
                   WHERE payload::text LIKE '%e4440000-0000-0000-0000-000000000e03%'),
          'its reply''s move to the channel is broadcast');
UPDATE public.servers SET federation_enabled = false WHERE id = '55555555-0000-0000-0000-000000000005';

-- ---------------------------------------------------------------------------
-- A deleted forum tag.
-- ---------------------------------------------------------------------------
INSERT INTO public.forum_tags (id, channel_id, name, position) VALUES
  ('e4440000-0000-0000-0000-0000000000b1', 'e4440000-0000-0000-0000-0000000000f2', 'gone', 0),
  ('e4440000-0000-0000-0000-0000000000b2', 'e4440000-0000-0000-0000-0000000000f2', 'kept', 1);
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT pg_temp.post('g' || n, 'e4440000-0000-0000-0000-0000000000f2', 'Tagged ' || n, 'text',
                    ARRAY['e4440000-0000-0000-0000-0000000000b1', 'e4440000-0000-0000-0000-0000000000b2']::uuid[])
  FROM generate_series(1, 3) n;
SELECT tests.clear_authentication();
CREATE TEMP TABLE forum_stamp AS
SELECT updated_at FROM public.forum_settings WHERE channel_id = 'e4440000-0000-0000-0000-0000000000f2';
DELETE FROM realtime.messages;
DELETE FROM tests.fed_jobs;
DELETE FROM public.forum_tags WHERE id = 'e4440000-0000-0000-0000-0000000000b1';
SELECT is((SELECT count(*)::int FROM public.threads
            WHERE channel_id = 'e4440000-0000-0000-0000-0000000000f2'
              AND applied_tags = ARRAY['e4440000-0000-0000-0000-0000000000b2']::uuid[]),
          3, 'a deleted tag leaves every post carrying it');
SELECT is((SELECT count(*)::int FROM realtime.messages WHERE payload ->> 'type' LIKE 'thread:%'), 0,
          'the posts broadcast no thread change');
SELECT is((SELECT count(*)::int FROM public.threads
            WHERE channel_id = 'e4440000-0000-0000-0000-0000000000f2' AND state_changed_at IS NOT NULL),
          0, 'nor take a THREAD_UPDATE stamp');
SELECT is((SELECT count(*)::int FROM tests.fed_jobs WHERE name = 'federate-thread'), 0, 'nor queue a thread update');
SELECT ok((SELECT updated_at FROM public.forum_settings WHERE channel_id = 'e4440000-0000-0000-0000-0000000000f2')
          > (SELECT updated_at FROM forum_stamp), 'the forum''s FORUM_UPDATE stamp moves');

INSERT INTO public.profiles (id, username, display_name, domain, is_local, federated_id) VALUES
  ('e4440000-0000-0000-0000-0000000000c9', 'hostuser444', 'Host User', 'host.test', false,
   'https://host.test/users/hostuser444');
INSERT INTO public.servers (id, name, owner, is_local_server, federation_enabled, ap_id, host_domain,
                            federation_domain, federation_inbox_url) VALUES
  ('e4440000-0000-0000-0000-0000000000c0', 'Copy 444', 'e4440000-0000-0000-0000-0000000000c9', false, true,
   'https://host.test/servers/e4440000-0000-0000-0000-0000000000c0', 'host.test', 'host.test',
   'https://host.test/servers/e4440000-0000-0000-0000-0000000000c0/inbox');
INSERT INTO public.user_servers (user_id, server_id, status, member_instance) VALUES
  ('22222222-0000-0000-0000-000000000002', 'e4440000-0000-0000-0000-0000000000c0', 'accepted', 'localhost'),
  ('e4440000-0000-0000-0000-0000000000c9', 'e4440000-0000-0000-0000-0000000000c0', 'accepted', 'host.test');
INSERT INTO public.channels (id, server_id, name, type, is_remote, ap_id) VALUES
  ('e4440000-0000-0000-0000-0000000000c1', 'e4440000-0000-0000-0000-0000000000c0', 'help', 15, true,
   'https://host.test/servers/e4440000-0000-0000-0000-0000000000c0/channels/e4440000-0000-0000-0000-0000000000c1'),
  ('e4440000-0000-0000-0000-0000000000c5', 'e4440000-0000-0000-0000-0000000000c0', 'later-forum', 0, true,
   'https://host.test/servers/e4440000-0000-0000-0000-0000000000c0/channels/e4440000-0000-0000-0000-0000000000c5');
INSERT INTO public.forum_tags (id, channel_id, name, position) VALUES
  ('e4440000-0000-0000-0000-0000000000b3', 'e4440000-0000-0000-0000-0000000000c1', 'host tag', 0);
INSERT INTO public.messages (id, channel_id, content, is_system, metadata)
SELECT ('e4440000-0000-0000-0000-00000000c1' || n)::uuid, 'e4440000-0000-0000-0000-0000000000c1',
       '[{"type":"text","text":"started a thread"}]', true,
       jsonb_build_object('type', 'thread_created', 'standalone', true,
                          'thread_id', 'e4440000-0000-0000-0000-00000000c2' || n)
  FROM generate_series(10, 11) n;
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by, ap_id, applied_tags)
SELECT ('e4440000-0000-0000-0000-00000000c2' || n)::uuid, 'e4440000-0000-0000-0000-0000000000c1',
       ('e4440000-0000-0000-0000-00000000c1' || n)::uuid, 'Copied ' || n, 'e4440000-0000-0000-0000-0000000000c9',
       'https://host.test/threads/' || n, ARRAY['e4440000-0000-0000-0000-0000000000b3']::uuid[]
  FROM generate_series(10, 11) n;
DELETE FROM realtime.messages;
SET LOCAL ROLE service_role;
DELETE FROM public.forum_tags WHERE id = 'e4440000-0000-0000-0000-0000000000b3';
RESET ROLE;
SELECT is((SELECT count(*)::int FROM realtime.messages
            WHERE topic = 'server-structure:e4440000-0000-0000-0000-0000000000c0' AND payload ->> 'type' = 'forum:update'),
          1, 'on a copy the cascade sends the forum''s one forum:update');
SELECT is((SELECT count(*)::int FROM realtime.messages WHERE payload ->> 'type' LIKE 'thread:%'), 0,
          'and no thread change');

-- A restricted channel's thread broadcast names the channel.
INSERT INTO public.channel_permission_overrides (channel_id, target_type, role_id, allow_permissions, deny_permissions)
SELECT 'e4440000-0000-0000-0000-0000000000d1', 'role', r.id, 0, 2
  FROM public.server_roles r WHERE r.server_id = '55555555-0000-0000-0000-000000000005' AND r.is_default;
INSERT INTO public.messages (id, channel_id, user_id, content) VALUES
  ('e4440000-0000-0000-0000-000000000d00', 'e4440000-0000-0000-0000-0000000000d1', '11111111-0000-0000-0000-000000000001', pg_temp.text('d'));
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by) VALUES
  ('e4440000-0000-0000-0000-000000000d02', 'e4440000-0000-0000-0000-0000000000d1',
   'e4440000-0000-0000-0000-000000000d00', 'Staff', '11111111-0000-0000-0000-000000000001');
DELETE FROM realtime.messages;
UPDATE public.threads SET name = 'Staff only' WHERE id = 'e4440000-0000-0000-0000-000000000d02';
SELECT is((SELECT payload -> 'new' ->> 'channel_id' FROM realtime.messages
            WHERE payload ->> 'type' = 'thread:update' AND (payload ->> 'restricted')::boolean),
          'e4440000-0000-0000-0000-0000000000d1', 'a restricted channel''s thread:update names its channel');

-- ---------------------------------------------------------------------------
-- The forum list and its search.
-- ---------------------------------------------------------------------------
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT pg_temp.post('p1', 'e4440000-0000-0000-0000-0000000000f3', 'Export fails', 'The export button does nothing');
SELECT pg_temp.post('p2', 'e4440000-0000-0000-0000-0000000000f3', 'Rate 50% off', 'Half price');
SELECT pg_temp.post('p3', 'e4440000-0000-0000-0000-0000000000f3', 'Rate 500 off', 'Five hundred');
SELECT tests.clear_authentication();
SELECT is((SELECT name_key || '|' || starter_key FROM public.forum_post_search WHERE thread_id = pg_temp.v('p1')),
          'export fails|["the export button does nothing"]', 'a post''s search row holds its title and its starter''s text');

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(pg_temp.found('export'), ARRAY['Export fails'], 'a search matches a title');
SELECT is(pg_temp.found('  BUTTON '), ARRAY['Export fails'], 'and a starter, whatever the case and the spaces around');
SELECT is(pg_temp.found('50%'), ARRAY['Rate 50% off'], 'a % of the query is a character');
SELECT is(pg_temp.found('x'), ARRAY['Export fails'], 'a query shorter than a trigram matches too');
SELECT is(pg_temp.found('nothing here'), '{}'::text[], 'a query no post holds finds none');
UPDATE public.messages SET content = pg_temp.text('Click the save icon') WHERE id = pg_temp.v('p1.m');
SELECT is(pg_temp.found('button'), '{}'::text[], 'an edited starter is searched as it reads now');
SELECT is(pg_temp.found('save icon'), ARRAY['Export fails'], 'its new words match');
UPDATE public.threads SET name = 'Import fails' WHERE id = pg_temp.v('p1');
SELECT is(pg_temp.found('import'), ARRAY['Import fails'], 'a renamed post is found by its new title');
SELECT is(pg_temp.found('export'), '{}'::text[], 'and not by its old one');
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
INSERT INTO public.messages (channel_id, thread_id, user_id, content) VALUES
  ('e4440000-0000-0000-0000-0000000000f3', pg_temp.v('p2'), '11111111-0000-0000-0000-000000000001', pg_temp.text('second words'));
SELECT tests.clear_authentication();
DELETE FROM public.messages WHERE id = pg_temp.v('p2.m');
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(pg_temp.found('second'), ARRAY['Rate 50% off'], 'with its starter gone a post is searched by its first message left');
SELECT tests.clear_authentication();

-- A stub: a post a federated message opened before its ChatThread.
INSERT INTO public.messages (id, channel_id, content, is_system, metadata) VALUES
  ('e4440000-0000-0000-0000-000000000f50', 'e4440000-0000-0000-0000-0000000000f3', '[{"type":"text","text":"started a thread"}]', true,
   '{"type": "thread_created", "standalone": true, "thread_id": "e4440000-0000-0000-0000-000000000f51"}');
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by, ap_id, federation_status) VALUES
  ('e4440000-0000-0000-0000-000000000f51', 'e4440000-0000-0000-0000-0000000000f3', 'e4440000-0000-0000-0000-000000000f50',
   'Stub post', NULL, 'https://remote.test/threads/f51', 'stub');
INSERT INTO public.messages (channel_id, thread_id, user_id, content) VALUES
  ('e4440000-0000-0000-0000-0000000000f3', 'e4440000-0000-0000-0000-000000000f51', '11111111-0000-0000-0000-000000000001',
   pg_temp.text('a reply that came first'));
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is((SELECT count(*)::int FROM public.list_forum_posts('e4440000-0000-0000-0000-0000000000f3')
            WHERE id = 'e4440000-0000-0000-0000-000000000f51'), 0, 'a stub is not listed');
SELECT is(pg_temp.found('stub post'), '{}'::text[], 'nor found');
SELECT tests.clear_authentication();
UPDATE public.threads SET federation_status = 'synced' WHERE id = 'e4440000-0000-0000-0000-000000000f51';
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(pg_temp.found('stub post'), ARRAY['Stub post'], 'a settled post is');
SELECT tests.clear_authentication();

-- A bot's starter names the bot as get_bot_authors does.
INSERT INTO public.bots (id, username, display_name, owner_id, is_public, bot_type) VALUES
  ('e4440000-0000-0000-0000-0000000000e1', 'helper444', 'Helper444', '11111111-0000-0000-0000-000000000001', false, NULL),
  ('e4440000-0000-0000-0000-0000000000e2', 'bridge444', 'Bridge444', '11111111-0000-0000-0000-000000000001', false, 'bridge');
INSERT INTO public.bot_server_permissions (bot_id, server_id, installed_by) VALUES
  ('e4440000-0000-0000-0000-0000000000e1', '55555555-0000-0000-0000-000000000005', '11111111-0000-0000-0000-000000000001');
INSERT INTO public.bot_server_permissions (bot_id, server_id, installed_by, is_active, read_messages, send_messages, manage_channels)
VALUES ('e4440000-0000-0000-0000-0000000000e2', '55555555-0000-0000-0000-000000000005', '11111111-0000-0000-0000-000000000001', true, true, true, true);
SELECT pg_temp.keep('bot', public.bot_create_thread('e4440000-0000-0000-0000-0000000000e1',
                                                    'e4440000-0000-0000-0000-0000000000f3', 'Bot post'));
INSERT INTO public.messages (channel_id, thread_id, bot_id, content) VALUES
  ('e4440000-0000-0000-0000-0000000000f3', pg_temp.v('bot'), 'e4440000-0000-0000-0000-0000000000e1', pg_temp.text('from a bot'));
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is((SELECT starter -> 'bot' ->> 'display_name' FROM public.list_forum_posts('e4440000-0000-0000-0000-0000000000f3')
            WHERE id = pg_temp.v('bot')), 'Helper444', 'a bot''s starter names the bot');
SELECT tests.clear_authentication();
UPDATE public.bot_server_permissions SET is_active = false WHERE bot_id = 'e4440000-0000-0000-0000-0000000000e1';
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is((SELECT starter -> 'bot' ->> 'display_name' FROM public.list_forum_posts('e4440000-0000-0000-0000-0000000000f3')
            WHERE id = pg_temp.v('bot')), 'Helper444', 'also after its installation ends, as on its messages');
SELECT tests.clear_authentication();

-- A copy's channel that becomes a forum: its threads take search rows.
INSERT INTO public.messages (id, channel_id, content, is_system, metadata) VALUES
  ('e4440000-0000-0000-0000-000000000c50', 'e4440000-0000-0000-0000-0000000000c5', '[{"type":"text","text":"started a thread"}]', true,
   '{"type": "thread_created", "standalone": true, "thread_id": "e4440000-0000-0000-0000-000000000c51"}');
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by, ap_id) VALUES
  ('e4440000-0000-0000-0000-000000000c51', 'e4440000-0000-0000-0000-0000000000c5', 'e4440000-0000-0000-0000-000000000c50',
   'Before forums', 'e4440000-0000-0000-0000-0000000000c9', 'https://host.test/threads/c51');
INSERT INTO public.messages (channel_id, thread_id, user_id, content) VALUES
  ('e4440000-0000-0000-0000-0000000000c5', 'e4440000-0000-0000-0000-000000000c51', 'e4440000-0000-0000-0000-0000000000c9',
   pg_temp.text('Switch words'));
SELECT is((SELECT count(*)::int FROM public.forum_post_search WHERE thread_id = 'e4440000-0000-0000-0000-000000000c51'),
          0, 'a thread outside a forum has no search row');
UPDATE public.channels SET type = 15 WHERE id = 'e4440000-0000-0000-0000-0000000000c5';
SELECT is((SELECT name_key || '|' || starter_key FROM public.forum_post_search
            WHERE thread_id = 'e4440000-0000-0000-0000-000000000c51'),
          'before forums|["switch words"]', 'a channel that becomes a forum fills its posts'' rows');

-- ---------------------------------------------------------------------------
-- channel_send_permission.
-- ---------------------------------------------------------------------------
INSERT INTO public.messages (id, channel_id, user_id, content) VALUES
  ('e4440000-0000-0000-0000-000000000700', '66666666-0000-0000-0000-000000000006', '22222222-0000-0000-0000-000000000002', pg_temp.text('l'));
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by, locked) VALUES
  ('e4440000-0000-0000-0000-000000000701', '66666666-0000-0000-0000-000000000006',
   'e4440000-0000-0000-0000-000000000700', 'Locked', '22222222-0000-0000-0000-000000000002', true);
SELECT tests.authenticate_as('cccccccc-0000-0000-0000-000000000003');
SELECT is(public.channel_send_permission('e4440000-0000-0000-0000-000000000701', '22222222-0000-0000-0000-000000000002'),
          'SEND_MESSAGES_IN_THREADS', 'a caller outside the channel hears what an unknown thread needs');
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(public.channel_send_permission('e4440000-0000-0000-0000-000000000701', '22222222-0000-0000-0000-000000000002'),
          'MANAGE_THREADS', 'a member hears that a locked thread needs MANAGE_THREADS');
SELECT tests.clear_authentication();
SELECT is(public.channel_send_permission('e4440000-0000-0000-0000-000000000701', '22222222-0000-0000-0000-000000000002'),
          'MANAGE_THREADS', 'and so does the service');

-- A post settled from a stub: another member's reply came before its creator's first message.
INSERT INTO public.messages (id, channel_id, content, is_system, metadata) VALUES
  ('e4440000-0000-0000-0000-000000000f40', 'e4440000-0000-0000-0000-0000000000f4', '[{"type":"text","text":"started a thread"}]', true,
   '{"type": "thread_created", "standalone": true, "thread_id": "e4440000-0000-0000-0000-000000000f41"}');
SELECT set_config('harmony.forum_post_open', 'on', true);
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by) VALUES
  ('e4440000-0000-0000-0000-000000000f41', 'e4440000-0000-0000-0000-0000000000f4', 'e4440000-0000-0000-0000-000000000f40',
   'Settled', '22222222-0000-0000-0000-000000000002');
SELECT set_config('harmony.forum_post_open', '', true);
INSERT INTO public.messages (channel_id, thread_id, user_id, content) VALUES
  ('e4440000-0000-0000-0000-0000000000f4', 'e4440000-0000-0000-0000-000000000f41', '11111111-0000-0000-0000-000000000001',
   pg_temp.text('first in'));
UPDATE public.server_roles SET permissions = permissions & ~(1::bigint << 13)
 WHERE server_id = '55555555-0000-0000-0000-000000000005' AND is_default;
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(public.channel_send_permission('e4440000-0000-0000-0000-000000000f41', '22222222-0000-0000-0000-000000000002'),
          'SEND_MESSAGES', 'the creator''s first message in their post needs SEND_MESSAGES after another''s reply');
SELECT lives_ok(
    $q$INSERT INTO public.messages (channel_id, thread_id, user_id, content) VALUES
         ('e4440000-0000-0000-0000-0000000000f4', 'e4440000-0000-0000-0000-000000000f41',
          '22222222-0000-0000-0000-000000000002', '[{"type": "text", "text": "the starter"}]')$q$,
    'a creator holding SEND_MESSAGES without SEND_MESSAGES_IN_THREADS sends it');
SELECT is(public.channel_send_permission('e4440000-0000-0000-0000-000000000f41', '22222222-0000-0000-0000-000000000002'),
          'SEND_MESSAGES_IN_THREADS', 'their next message is a reply');
SELECT throws_ok(
    $q$INSERT INTO public.messages (channel_id, thread_id, user_id, content) VALUES
         ('e4440000-0000-0000-0000-0000000000f4', 'e4440000-0000-0000-0000-000000000f41',
          '22222222-0000-0000-0000-000000000002', '[{"type": "text", "text": "again"}]')$q$,
    '42501', NULL, 'which SEND_MESSAGES alone does not allow');
SELECT tests.clear_authentication();
UPDATE public.server_roles SET permissions = permissions | (1::bigint << 13)
 WHERE server_id = '55555555-0000-0000-0000-000000000005' AND is_default;

-- ---------------------------------------------------------------------------
-- Permission bits a client writes.
-- ---------------------------------------------------------------------------
INSERT INTO public.server_roles (id, server_id, name, position, permissions)
SELECT ('e4440000-0000-0000-0000-0000000005' || lpad(n::text, 2, '0'))::uuid, '55555555-0000-0000-0000-000000000005',
       'Bits ' || n, 10 + n, 0
  FROM generate_series(1, 5) n;
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT set_config('request.headers', '', true);
INSERT INTO public.channel_permission_overrides (id, channel_id, target_type, role_id, allow_permissions, deny_permissions) VALUES
  ('e4440000-0000-0000-0000-000000000601', '66666666-0000-0000-0000-000000000006', 'role', 'e4440000-0000-0000-0000-000000000501', 4, 0),
  ('e4440000-0000-0000-0000-000000000602', '66666666-0000-0000-0000-000000000006', 'role', 'e4440000-0000-0000-0000-000000000502', 0, 4),
  ('e4440000-0000-0000-0000-000000000603', '66666666-0000-0000-0000-000000000006', 'role', 'e4440000-0000-0000-0000-000000000503', 4294967296, 0);
SELECT is((SELECT array_agg(allow_permissions || '/' || deny_permissions ORDER BY id) FROM public.channel_permission_overrides
            WHERE id IN ('e4440000-0000-0000-0000-000000000601', 'e4440000-0000-0000-0000-000000000602')),
          ARRAY['4294967300/0', '0/4294967300'],
          'an override inserted without the preference: MANAGE_THREADS follows MANAGE_CHANNELS in allow and deny');
SELECT is((SELECT allow_permissions FROM public.channel_permission_overrides WHERE id = 'e4440000-0000-0000-0000-000000000603'),
          4294967296::bigint, 'an insert that sets MANAGE_THREADS names it');
SELECT set_config('request.headers', '{"prefer": "harmony-permission-bits=8589934591"}', true);
INSERT INTO public.channel_permission_overrides (id, channel_id, target_type, role_id, allow_permissions, deny_permissions) VALUES
  ('e4440000-0000-0000-0000-000000000604', '66666666-0000-0000-0000-000000000006', 'role', 'e4440000-0000-0000-0000-000000000504', 4, 0);
SELECT is((SELECT allow_permissions FROM public.channel_permission_overrides WHERE id = 'e4440000-0000-0000-0000-000000000604'),
          4::bigint, 'with the preference the insert stores the bits as sent');
SELECT set_config('request.headers', '{"prefer": "harmony-permission-bits=1108101562367"}', true);
INSERT INTO public.channel_permission_overrides (id, channel_id, target_type, role_id, allow_permissions, deny_permissions) VALUES
  ('e4440000-0000-0000-0000-000000000605', '66666666-0000-0000-0000-000000000006', 'role', 'e4440000-0000-0000-0000-000000000505', 1099511627780, 0);
SELECT is((SELECT allow_permissions FROM public.channel_permission_overrides WHERE id = 'e4440000-0000-0000-0000-000000000605'),
          4::bigint, 'a bit permission_bit_names() does not name is not stored, even named by the preference');
SELECT set_config('request.headers', '', true);
INSERT INTO public.server_roles (id, server_id, name, position, permissions) VALUES
  ('e4440000-0000-0000-0000-000000000506', '55555555-0000-0000-0000-000000000005', 'New 444', 20, 4);
SELECT is((SELECT permissions FROM public.server_roles WHERE id = 'e4440000-0000-0000-0000-000000000506'),
          4294967300::bigint, 'a role inserted without the preference: MANAGE_THREADS follows MANAGE_CHANNELS');
SELECT set_config('request.headers', '{"prefer": "harmony-permission-bits=1108101562367"}', true);
UPDATE public.server_roles SET permissions = 1099511627780 WHERE id = 'e4440000-0000-0000-0000-000000000506';
SELECT is((SELECT permissions FROM public.server_roles WHERE id = 'e4440000-0000-0000-0000-000000000506'),
          4::bigint, 'nor updated');
SELECT set_config('request.headers', '', true);
SELECT tests.clear_authentication();

SELECT throws_ok($q$SELECT public.assert_grantable_bits('{"ADMINISTRATOR": true}', 1099511627776)$q$, '42501', NULL,
                 'a grant of a bit no permission is named for is refused, to an administrator too');
SELECT throws_ok($q$SELECT public.assert_grantable_bits('{"ADMINISTRATOR": true}', -9223372036854775808)$q$, '42501', NULL,
                 'bit 63 too');
SELECT lives_ok($q$SELECT public.assert_grantable_bits('{"MANAGE_THREADS": true}', 4294967296)$q$,
                'a named bit the granter holds passes');
SELECT throws_ok($q$SELECT public.assert_grantable_bits('{"MANAGE_THREADS": false}', 4294967296)$q$, '42501',
                 'Cannot grant MANAGE_THREADS without holding it', 'and one it lacks is refused');

-- ---------------------------------------------------------------------------
-- The idle sweep.
-- ---------------------------------------------------------------------------
SELECT is(has_function_privilege('anon', 'public.auto_archive_threads()', 'EXECUTE'), false, 'anon runs no idle sweep');
SELECT is(has_function_privilege('authenticated', 'public.auto_archive_threads()', 'EXECUTE'), true,
          'a client does: one before 1.9.10 calls it when it opens a server');
SELECT ok(EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'idx_threads_idle'), 'the sweep reads the open threads'' index');
INSERT INTO public.messages (id, channel_id, user_id, content) VALUES
  ('e4440000-0000-0000-0000-000000000800', '66666666-0000-0000-0000-000000000006', '22222222-0000-0000-0000-000000000002', pg_temp.text('i1')),
  ('e4440000-0000-0000-0000-000000000810', '66666666-0000-0000-0000-000000000006', '22222222-0000-0000-0000-000000000002', pg_temp.text('i2'));
DELETE FROM public.thread_idle_sweep;
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by, last_message_at) VALUES
  ('e4440000-0000-0000-0000-000000000801', '66666666-0000-0000-0000-000000000006', 'e4440000-0000-0000-0000-000000000800',
   'Idle one', '22222222-0000-0000-0000-000000000002', now() - interval '2 days');
SELECT public.auto_archive_threads();
SELECT is((SELECT archived AND auto_archived FROM public.threads WHERE id = 'e4440000-0000-0000-0000-000000000801'), true,
          'the sweep closes an idle thread');
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by, last_message_at) VALUES
  ('e4440000-0000-0000-0000-000000000811', '66666666-0000-0000-0000-000000000006', 'e4440000-0000-0000-0000-000000000810',
   'Idle two', '22222222-0000-0000-0000-000000000002', now() - interval '2 days');
SELECT public.auto_archive_threads();
SELECT is((SELECT archived FROM public.threads WHERE id = 'e4440000-0000-0000-0000-000000000811'), false,
          'a call within 60 seconds of the last sweep sweeps nothing');
UPDATE public.thread_idle_sweep SET ran_at = now() - interval '61 seconds';
SELECT public.auto_archive_threads();
SELECT is((SELECT archived FROM public.threads WHERE id = 'e4440000-0000-0000-0000-000000000811'), true,
          'the first call 60 seconds on sweeps');
SELECT ok(NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron')
          OR EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'thread-idle-sweep'
                                              AND command = 'SELECT public.auto_archive_threads()'),
          'pg_cron runs the sweep every minute where installed');

-- ---------------------------------------------------------------------------
-- AutoMod on a bot's thread title.
-- ---------------------------------------------------------------------------
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT public.update_server_automod_settings('55555555-0000-0000-0000-000000000005',
    '{"enabled": true, "exempt_bots": false}'::jsonb) IS NOT NULL;
SELECT public.upsert_server_automod_rule('55555555-0000-0000-0000-000000000005',
    '{"name": "Words", "rule_type": "keyword", "config": {"keywords": ["forbidden"]},
      "actions": {"block": true, "alert": false}}'::jsonb) IS NOT NULL;
SELECT tests.clear_authentication();
INSERT INTO public.discord_bridges (id, server_id, mode, bot_id, discord_guild_id, created_by)
VALUES ('e4440000-0000-0000-0000-0000000000d9', '55555555-0000-0000-0000-000000000005', 'self',
        'e4440000-0000-0000-0000-0000000000e2', '900000000000000444', '11111111-0000-0000-0000-000000000001');
INSERT INTO public.discord_bridge_channels (bridge_id, harmony_channel_id, discord_channel_id, direction) VALUES
  ('e4440000-0000-0000-0000-0000000000d9', '66666666-0000-0000-0000-000000000006', '4440000000000000002', 'both');

SELECT is(public.bot_create_thread('e4440000-0000-0000-0000-0000000000e1', 'e4440000-0000-0000-0000-0000000000f3',
                                   'A forbidden title'),
          NULL::uuid, 'a bot''s title AutoMod blocks opens no post: the call returns NULL');
SELECT is((SELECT count(*)::int FROM public.threads WHERE name = 'A forbidden title'), 0, 'and writes nothing');
SELECT is((SELECT count(*)::int FROM public.automod_events
            WHERE bot_id = 'e4440000-0000-0000-0000-0000000000e1' AND rule_name = 'Words' AND 'block' = ANY (actions)),
          1, 'AutoMod''s record of the block stays');
SELECT is(COALESCE(current_setting('harmony.automod_thread_bot', true), ''), '', 'the call leaves no title judged after it');
SELECT pg_temp.keep('bridged', public.bot_create_thread(
    'e4440000-0000-0000-0000-0000000000e2', '66666666-0000-0000-0000-000000000006', 'Bridged', NULL,
    '4440000000000000009', '{"id": "444000000000000001", "username": "du444"}'::jsonb));
SELECT ok(pg_temp.v('bridged') IS NOT NULL, 'a clean title opens the thread');
SELECT is(public.bot_update_thread('e4440000-0000-0000-0000-0000000000e2', pg_temp.v('bridged'),
                                   '{"name": "forbidden name", "archived": true, "discord_user": {"id": "444000000000000001"}}'),
          NULL::uuid, 'a bridged rename AutoMod blocks returns NULL');
SELECT is((SELECT name || '/' || archived FROM public.threads WHERE id = pg_temp.v('bridged')), 'Bridged/false',
          'and changes nothing of its patch');
SELECT is((SELECT count(*)::int FROM public.automod_events
            WHERE bot_id = 'e4440000-0000-0000-0000-0000000000e2' AND details ->> 'author_key' = 'discord:444000000000000001'),
          1, 'the block is recorded under the Discord author');
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT public.update_server_automod_settings('55555555-0000-0000-0000-000000000005', '{"exempt_bots": true}'::jsonb) IS NOT NULL;
SELECT tests.clear_authentication();
SELECT is(public.bot_update_thread('e4440000-0000-0000-0000-0000000000e2', pg_temp.v('bridged'),
                                   '{"name": "forbidden name", "discord_user": {"id": "444000000000000001"}}'),
          pg_temp.v('bridged'), 'under exempt_bots a bridged author meets the author rules alone');

SELECT * FROM finish();
ROLLBACK;
