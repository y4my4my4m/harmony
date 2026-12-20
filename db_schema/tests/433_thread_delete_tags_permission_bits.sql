-- 20261203100001_forum_channels.sql: a deleted thread takes its messages (delete_thread_messages),
-- a client's permission write changes the bits it names (keep_unnamed_permission_bits), and
-- save_forum_tags deletes the tags p_removed names and no other.
--
-- Fixture server_1: alice owns it, bob is a member. Channel general. Added here:
--   forum  d4330000…f1 with tags a1 'question', a2 'solved', a3 'bug'
--   role   d4330000…b1 'Moderators', MANAGE_CHANNELS | SEND_MESSAGES | MANAGE_THREADS
--   copy   d4330000…c0, a copy of https://host.test/servers/d4330000…c0, channel d4330000…c1
--
-- queue_federation_job is replaced for the transaction with a recorder into tests.fed_jobs:
-- pg_notify delivers only at commit and every file rolls back.
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(60);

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

CREATE OR REPLACE FUNCTION pg_temp.message_deletes(p_ids uuid[]) RETURNS integer
LANGUAGE sql STABLE AS $fn$
  SELECT count(*)::int FROM tests.fed_jobs
   WHERE name = 'federate-channel-message-delete' AND (data ->> 'message_id')::uuid = ANY (p_ids)
$fn$;

CREATE OR REPLACE FUNCTION pg_temp.rows_in(p_channel uuid) RETURNS integer
LANGUAGE sql STABLE AS $fn$ SELECT count(*)::int FROM public.messages WHERE channel_id = p_channel $fn$;

UPDATE public.server_automod_settings SET enabled = false WHERE server_id = '55555555-0000-0000-0000-000000000005';

INSERT INTO public.channels (id, server_id, name, type)
VALUES ('d4330000-0000-0000-0000-0000000000f1', '55555555-0000-0000-0000-000000000005', 'help', 15);
INSERT INTO public.forum_tags (id, channel_id, name, moderated, position) VALUES
    ('d4330000-0000-0000-0000-0000000000a1', 'd4330000-0000-0000-0000-0000000000f1', 'question', false, 0),
    ('d4330000-0000-0000-0000-0000000000a2', 'd4330000-0000-0000-0000-0000000000f1', 'solved', true, 1),
    ('d4330000-0000-0000-0000-0000000000a3', 'd4330000-0000-0000-0000-0000000000f1', 'bug', false, 2);

-- ---------------------------------------------------------------------------
-- A forum post deleted by the server's owner: it holds another member's reply.
-- ---------------------------------------------------------------------------
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT set_config('t.post', (public.create_forum_post(
    'd4330000-0000-0000-0000-0000000000f1', 'Export fails',
    ARRAY['d4330000-0000-0000-0000-0000000000a3']::uuid[],
    '{"content": [{"type": "text", "text": "The export button does nothing"}]}'::jsonb) ->> 'thread_id'), true);
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
INSERT INTO public.messages (id, channel_id, thread_id, user_id, content) VALUES
  ('d4330000-0000-0000-0000-000000000002', 'd4330000-0000-0000-0000-0000000000f1', current_setting('t.post')::uuid,
   '11111111-0000-0000-0000-000000000001', '[{"type":"text","text":"Which browser"}]');
SELECT tests.clear_authentication();
INSERT INTO public.messages (id, channel_id, thread_id, user_id, content, media_paths) VALUES
  ('d4330000-0000-0000-0000-000000000003', 'd4330000-0000-0000-0000-0000000000f1', current_setting('t.post')::uuid,
   '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"Screenshot attached"}]',
   ARRAY['c/d4330000-0000-0000-0000-0000000000f1/shot.png']);
INSERT INTO public.reactions (message_id, user_id, custom_emoji_content)
VALUES ('d4330000-0000-0000-0000-000000000002', '22222222-0000-0000-0000-000000000002', '👍');

SELECT is(pg_temp.rows_in('d4330000-0000-0000-0000-0000000000f1'), 4,
          'a post of three messages holds four rows in its forum, the notice with them');
SELECT ok((SELECT count(*) FROM public.message_search_index
            WHERE message_id = 'd4330000-0000-0000-0000-000000000002') = 1,
          'a reply has its search row');

DELETE FROM realtime.messages;
DELETE FROM tests.fed_jobs;
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok(
    $q$DELETE FROM public.threads WHERE id = current_setting('t.post')::uuid$q$,
    'the server''s owner deletes the post');
SELECT tests.clear_authentication();

SELECT is((SELECT count(*)::int FROM public.threads WHERE id = current_setting('t.post')::uuid), 0,
          'the post is gone');
SELECT is(pg_temp.rows_in('d4330000-0000-0000-0000-0000000000f1'), 0,
          'no row of the post is left in the forum: starter, replies and notice go');
SELECT is((SELECT count(*)::int FROM public.reactions WHERE message_id = 'd4330000-0000-0000-0000-000000000002'), 0,
          'reactions go with their message');
SELECT is((SELECT count(*)::int FROM public.message_search_index
            WHERE message_id = 'd4330000-0000-0000-0000-000000000002'), 0,
          'search rows go with their message');
SELECT ok(EXISTS (SELECT 1 FROM tests.fed_jobs
                   WHERE name = 'delete-message-media'
                     AND data -> 'paths' ? 'c/d4330000-0000-0000-0000-0000000000f1/shot.png'),
          'an attachment''s object is queued for removal');
SELECT is((SELECT count(*)::int FROM realtime.messages
            WHERE topic = 'server-structure:55555555-0000-0000-0000-000000000005'
              AND payload ->> 'type' = 'thread:delete'
              AND payload -> 'old' ->> 'id' = current_setting('t.post')),
          1, 'thread:delete is broadcast once');
SELECT is((SELECT count(*)::int FROM tests.fed_jobs WHERE name LIKE 'federate-%'), 0,
          'a server with federation off queues no Delete');

-- ---------------------------------------------------------------------------
-- Threads of a text channel.
-- ---------------------------------------------------------------------------
INSERT INTO public.messages (id, channel_id, user_id, content) VALUES
  ('d4330000-0000-0000-0000-000000000010', '66666666-0000-0000-0000-000000000006',
   '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"starter"}]');
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT set_config('t.started', public.create_thread('d4330000-0000-0000-0000-000000000010', 'Started', 1440)::text, true);
SELECT set_config('t.alone', public.create_channel_thread('66666666-0000-0000-0000-000000000006', 'Alone')::text, true);
INSERT INTO public.messages (id, channel_id, thread_id, user_id, content) VALUES
  ('d4330000-0000-0000-0000-000000000011', '66666666-0000-0000-0000-000000000006', current_setting('t.started')::uuid,
   '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"first reply"}]'),
  ('d4330000-0000-0000-0000-000000000012', '66666666-0000-0000-0000-000000000006', current_setting('t.started')::uuid,
   '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"second reply"}]'),
  ('d4330000-0000-0000-0000-000000000013', '66666666-0000-0000-0000-000000000006', current_setting('t.alone')::uuid,
   '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"in the standalone thread"}]');
SELECT set_config('t.top', pg_temp.rows_in('66666666-0000-0000-0000-000000000006')::text, true);
DELETE FROM public.threads WHERE id IN (current_setting('t.started')::uuid, current_setting('t.alone')::uuid);
SELECT tests.clear_authentication();

SELECT is((SELECT count(*)::int FROM public.messages
            WHERE id IN ('d4330000-0000-0000-0000-000000000011', 'd4330000-0000-0000-0000-000000000012',
                         'd4330000-0000-0000-0000-000000000013')),
          0, 'the replies of a text channel''s deleted threads are deleted');
SELECT is(pg_temp.rows_in('66666666-0000-0000-0000-000000000006'), current_setting('t.top')::int - 3,
          'and nothing else of the channel is');
SELECT is((SELECT is_deleted FROM public.messages WHERE id = 'd4330000-0000-0000-0000-000000000010'),
          false, 'the message a thread started from stays');
SELECT is((SELECT count(*)::int FROM public.messages
            WHERE channel_id = '66666666-0000-0000-0000-000000000006'
              AND metadata ->> 'type' = 'thread_created'
              AND metadata ->> 'thread_id' = current_setting('t.alone')),
          1, 'a text channel keeps the notice of a deleted standalone thread');

-- The last message deleted: the emptied thread goes (delete_emptied_thread), its rows with it.
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT set_config('t.emptied', public.create_channel_thread('66666666-0000-0000-0000-000000000006', 'Emptied')::text, true);
INSERT INTO public.messages (id, channel_id, thread_id, user_id, content) VALUES
  ('d4330000-0000-0000-0000-000000000014', '66666666-0000-0000-0000-000000000006', current_setting('t.emptied')::uuid,
   '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"only one"}]');
SELECT lives_ok(
    $q$UPDATE public.messages SET is_deleted = true, content = '[{"type":"text","text":"[deleted]"}]'
        WHERE id = 'd4330000-0000-0000-0000-000000000014'$q$,
    'the only message of a thread is deleted');
SELECT tests.clear_authentication();
SELECT is((SELECT count(*)::int FROM public.threads WHERE id = current_setting('t.emptied')::uuid)
          + (SELECT count(*)::int FROM public.messages WHERE id = 'd4330000-0000-0000-0000-000000000014'),
          0, 'the emptied thread and its deleted row are gone');

-- A message hard-deleted with the thread it started: another member's reply stays in the channel.
INSERT INTO public.messages (id, channel_id, user_id, content) VALUES
  ('d4330000-0000-0000-0000-000000000020', '66666666-0000-0000-0000-000000000006',
   '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"starter, removed"}]');
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT set_config('t.cascade', public.create_thread('d4330000-0000-0000-0000-000000000020', 'Cascade', 1440)::text, true);
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
INSERT INTO public.messages (id, channel_id, thread_id, user_id, content) VALUES
  ('d4330000-0000-0000-0000-000000000021', '66666666-0000-0000-0000-000000000006', current_setting('t.cascade')::uuid,
   '11111111-0000-0000-0000-000000000001', '[{"type":"text","text":"reply under a removed starter"}]');
SELECT tests.clear_authentication();
SET LOCAL ROLE service_role;
DELETE FROM public.messages WHERE id = 'd4330000-0000-0000-0000-000000000020';
RESET ROLE;
SELECT is((SELECT channel_id::text || '/' || COALESCE(thread_id::text, 'top level') || '/' || is_deleted::text
             FROM public.messages WHERE id = 'd4330000-0000-0000-0000-000000000021'),
          '66666666-0000-0000-0000-000000000006/top level/false',
          'a thread that goes with its hard-deleted starter leaves its replies to the channel');

-- A channel deleted with a thread that holds messages.
INSERT INTO public.channels (id, server_id, name, type) VALUES
  ('d4330000-0000-0000-0000-0000000000d1', '55555555-0000-0000-0000-000000000005', 'doomed', 0);
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT set_config('t.doomed', public.create_channel_thread('d4330000-0000-0000-0000-0000000000d1', 'Doomed')::text, true);
INSERT INTO public.messages (channel_id, thread_id, user_id, content) VALUES
  ('d4330000-0000-0000-0000-0000000000d1', current_setting('t.doomed')::uuid,
   '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"in a doomed channel"}]');
SELECT tests.clear_authentication();
SELECT lives_ok(
    $q$DELETE FROM public.channels WHERE id = 'd4330000-0000-0000-0000-0000000000d1'$q$,
    'a channel is deleted with a thread that holds messages');
SELECT is(pg_temp.rows_in('d4330000-0000-0000-0000-0000000000d1'), 0, 'its messages go with it');

-- ---------------------------------------------------------------------------
-- A federated host: the thread's Delete stands for its messages.
-- ---------------------------------------------------------------------------
UPDATE public.servers SET federation_enabled = true WHERE id = '55555555-0000-0000-0000-000000000005';

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT set_config('t.fed', (public.create_forum_post(
    'd4330000-0000-0000-0000-0000000000f1', 'Federated post', '{}',
    '{"content": [{"type": "text", "text": "starter of a federated post"}]}'::jsonb) ->> 'thread_id'), true);
SELECT set_config('t.fed_starter',
    (SELECT id::text FROM public.messages WHERE thread_id = current_setting('t.fed')::uuid), true);
INSERT INTO public.messages (id, channel_id, thread_id, user_id, content) VALUES
  ('d4330000-0000-0000-0000-000000000031', 'd4330000-0000-0000-0000-0000000000f1', current_setting('t.fed')::uuid,
   '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"a live reply"}]'),
  ('d4330000-0000-0000-0000-000000000032', 'd4330000-0000-0000-0000-0000000000f1', current_setting('t.fed')::uuid,
   '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"a reply deleted before"}]');
UPDATE public.messages SET is_deleted = true WHERE id = 'd4330000-0000-0000-0000-000000000032';
SELECT tests.clear_authentication();
INSERT INTO public.messages (id, channel_id, thread_id, content, is_system, metadata) VALUES
  ('d4330000-0000-0000-0000-000000000033', 'd4330000-0000-0000-0000-0000000000f1', current_setting('t.fed')::uuid,
   '[{"type":"text","text":"renamed the thread"}]', true, '{"type":"thread_renamed"}');

DELETE FROM tests.fed_jobs;
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok(
    $q$DELETE FROM public.threads WHERE id = current_setting('t.fed')::uuid$q$,
    'the owner deletes another member''s post on a federated server');
SELECT tests.clear_authentication();

SELECT is(pg_temp.rows_in('d4330000-0000-0000-0000-0000000000f1'), 0, 'every row of the post is gone');
SELECT is(pg_temp.message_deletes(ARRAY[current_setting('t.fed_starter')::uuid,
                                        'd4330000-0000-0000-0000-000000000031']::uuid[]),
          0, 'a live message queues no Delete of its own');
SELECT is(pg_temp.message_deletes(ARRAY['d4330000-0000-0000-0000-000000000032',
                                        'd4330000-0000-0000-0000-000000000033']::uuid[]),
          0, 'a message deleted before and a system row queue none');
SELECT is((SELECT array_agg(name ORDER BY seq) FROM tests.fed_jobs WHERE name LIKE 'federate-%'),
          ARRAY['federate-thread'],
          'the thread''s Delete is the one federation job');
SELECT is((SELECT data - 'ap_id' - 'created_by' FROM tests.fed_jobs WHERE name = 'federate-thread'),
          jsonb_build_object('type', 'delete', 'thread_id', current_setting('t.fed'),
                             'channel_id', 'd4330000-0000-0000-0000-0000000000f1',
                             'server_id', '55555555-0000-0000-0000-000000000005', 'server_is_local', true,
                             'keeps_messages', false),
          'it names the post, its messages going with it');

UPDATE public.servers SET federation_enabled = false WHERE id = '55555555-0000-0000-0000-000000000005';

-- ---------------------------------------------------------------------------
-- A copy: the host's thread Delete removes the thread's messages here.
-- ---------------------------------------------------------------------------
INSERT INTO public.profiles (id, username, display_name, domain, is_local, federated_id) VALUES
  ('d4330000-0000-0000-0000-0000000000e1', 'hostuser433', 'Host User', 'host.test', false,
   'https://host.test/users/hostuser433');
INSERT INTO public.servers (id, name, owner, is_local_server, federation_enabled, ap_id, host_domain,
                            federation_domain, federation_inbox_url) VALUES
  ('d4330000-0000-0000-0000-0000000000c0', 'Copy 433', 'd4330000-0000-0000-0000-0000000000e1', false, true,
   'https://host.test/servers/d4330000-0000-0000-0000-0000000000c0', 'host.test', 'host.test',
   'https://host.test/servers/d4330000-0000-0000-0000-0000000000c0/inbox');
INSERT INTO public.user_servers (user_id, server_id, status, member_instance) VALUES
  ('22222222-0000-0000-0000-000000000002', 'd4330000-0000-0000-0000-0000000000c0', 'accepted', 'localhost'),
  ('d4330000-0000-0000-0000-0000000000e1', 'd4330000-0000-0000-0000-0000000000c0', 'accepted', 'host.test');
INSERT INTO public.channels (id, server_id, name, type, is_remote, ap_id) VALUES
  ('d4330000-0000-0000-0000-0000000000c1', 'd4330000-0000-0000-0000-0000000000c0', 'help', 15, true,
   'https://host.test/servers/d4330000-0000-0000-0000-0000000000c0/channels/d4330000-0000-0000-0000-0000000000c1');
INSERT INTO public.messages (id, channel_id, content, is_system, metadata) VALUES
  ('d4330000-0000-0000-0000-0000000000c2', 'd4330000-0000-0000-0000-0000000000c1',
   '[{"type":"text","text":"started a thread"}]', true,
   '{"type":"thread_created","standalone":true,"thread_id":"d4330000-0000-0000-0000-0000000000c3"}');
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by, ap_id) VALUES
  ('d4330000-0000-0000-0000-0000000000c3', 'd4330000-0000-0000-0000-0000000000c1', 'd4330000-0000-0000-0000-0000000000c2',
   'Copied post', 'd4330000-0000-0000-0000-0000000000e1', 'https://host.test/threads/d4330000-0000-0000-0000-0000000000c3');
INSERT INTO public.messages (id, channel_id, thread_id, user_id, content, metadata) VALUES
  ('d4330000-0000-0000-0000-0000000000c4', 'd4330000-0000-0000-0000-0000000000c1', 'd4330000-0000-0000-0000-0000000000c3',
   'd4330000-0000-0000-0000-0000000000e1', '[{"type":"text","text":"from the host"}]',
   '{"federated":true,"ap_id":"https://host.test/messages/d4330000-0000-0000-0000-0000000000c4"}'),
  ('d4330000-0000-0000-0000-0000000000c5', 'd4330000-0000-0000-0000-0000000000c1', 'd4330000-0000-0000-0000-0000000000c3',
   '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"a local member''s reply"}]', '{}');
DELETE FROM tests.fed_jobs;

SET LOCAL ROLE service_role;
DELETE FROM public.threads WHERE id = 'd4330000-0000-0000-0000-0000000000c3';
RESET ROLE;
SELECT is(pg_temp.rows_in('d4330000-0000-0000-0000-0000000000c1'), 0,
          'the host''s Delete of a post removes its messages and notice on the copy');
SELECT is((SELECT count(*)::int FROM tests.fed_jobs WHERE name LIKE 'federate-%'), 0,
          'and the copy queues no Delete of its own');

SELECT ok(EXISTS (SELECT 1 FROM pg_trigger t
                   WHERE t.tgrelid = 'public.threads'::regclass AND t.tgname = 'A_threads_delete_messages'
                     AND t.tgenabled = 'O'
                     AND t.tgname < ALL (SELECT r.tgname FROM pg_trigger r
                                          WHERE r.tgrelid = 'public.threads'::regclass AND r.tgisinternal)),
          'the trigger sorts before the foreign keys'' action triggers on threads');

-- ---------------------------------------------------------------------------
-- Permission bits: a write changes the bits it names.
-- ---------------------------------------------------------------------------
-- MANAGE_CHANNELS 4, SEND_MESSAGES 4096, MANAGE_THREADS 4294967296.
INSERT INTO public.server_roles (id, server_id, name, position, permissions) VALUES
  ('d4330000-0000-0000-0000-0000000000b1', '55555555-0000-0000-0000-000000000005', 'Moderators', 5, 4294971396),
  ('d4330000-0000-0000-0000-0000000000b2', '55555555-0000-0000-0000-000000000005', 'Helpers', 4, 4);
INSERT INTO public.channel_permission_overrides (id, channel_id, target_type, role_id, allow_permissions, deny_permissions) VALUES
  ('d4330000-0000-0000-0000-0000000000b3', '66666666-0000-0000-0000-000000000006', 'role',
   'd4330000-0000-0000-0000-0000000000b1', 4294967300, 4096),
  ('d4330000-0000-0000-0000-0000000000b4', 'd4330000-0000-0000-0000-0000000000f1', 'role',
   'd4330000-0000-0000-0000-0000000000b1', 4096, 4294967300);

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');

-- A client before 1.9.10: the mask of the 32 names it knows, no preference.
UPDATE public.server_roles SET name = 'Mods', permissions = 4 WHERE id = 'd4330000-0000-0000-0000-0000000000b1';
SELECT is((SELECT permissions FROM public.server_roles WHERE id = 'd4330000-0000-0000-0000-0000000000b1'),
          4294967300, 'a role saved by a client naming 32 bits keeps MANAGE_THREADS and takes the rest');
UPDATE public.server_roles SET permissions = 4294967300 WHERE id = 'd4330000-0000-0000-0000-0000000000b2';
SELECT is((SELECT permissions FROM public.server_roles WHERE id = 'd4330000-0000-0000-0000-0000000000b2'),
          4::bigint, 'and grants no bit it does not name');
UPDATE public.channel_permission_overrides SET allow_permissions = 4096, deny_permissions = 0
 WHERE id = 'd4330000-0000-0000-0000-0000000000b3';
SELECT is((SELECT allow_permissions || '/' || deny_permissions FROM public.channel_permission_overrides
            WHERE id = 'd4330000-0000-0000-0000-0000000000b3'),
          '4096/0', 'an override''s allow that drops MANAGE_CHANNELS drops MANAGE_THREADS with it');
UPDATE public.channel_permission_overrides SET allow_permissions = 0, deny_permissions = 4
 WHERE id = 'd4330000-0000-0000-0000-0000000000b4';
SELECT is((SELECT allow_permissions || '/' || deny_permissions FROM public.channel_permission_overrides
            WHERE id = 'd4330000-0000-0000-0000-0000000000b4'),
          '0/4294967300', 'and so does its deny');

-- 1.9.10: harmony-permission-bits names bits 0 to 32.
SELECT set_config('request.headers', '{"prefer": "harmony-permission-bits=8589934591, return=representation"}', true);
UPDATE public.server_roles SET permissions = 4 WHERE id = 'd4330000-0000-0000-0000-0000000000b1';
SELECT is((SELECT permissions FROM public.server_roles WHERE id = 'd4330000-0000-0000-0000-0000000000b1'),
          4::bigint, 'a client naming bit 32 clears MANAGE_THREADS on a role');
UPDATE public.server_roles SET permissions = 4294967300 WHERE id = 'd4330000-0000-0000-0000-0000000000b2';
SELECT is((SELECT permissions FROM public.server_roles WHERE id = 'd4330000-0000-0000-0000-0000000000b2'),
          4294967300, 'and grants it');
UPDATE public.channel_permission_overrides SET allow_permissions = 4096, deny_permissions = 0
 WHERE id IN ('d4330000-0000-0000-0000-0000000000b3', 'd4330000-0000-0000-0000-0000000000b4');
SELECT is((SELECT array_agg(allow_permissions || '/' || deny_permissions ORDER BY id) FROM public.channel_permission_overrides
            WHERE id IN ('d4330000-0000-0000-0000-0000000000b3', 'd4330000-0000-0000-0000-0000000000b4')),
          ARRAY['4096/0', '4096/0'], 'and clears it on an override''s allow and deny');

-- A preference naming one bit changes that bit.
SELECT set_config('request.headers', '{"prefer": "return=minimal,harmony-permission-bits=4096"}', true);
UPDATE public.server_roles SET permissions = 4096 WHERE id = 'd4330000-0000-0000-0000-0000000000b2';
SELECT is((SELECT permissions FROM public.server_roles WHERE id = 'd4330000-0000-0000-0000-0000000000b2'),
          4294971396, 'a write naming one bit changes that bit');
SELECT set_config('request.headers', '{"prefer": "harmony-permission-bits=all"}', true);
UPDATE public.server_roles SET permissions = 4 WHERE id = 'd4330000-0000-0000-0000-0000000000b2';
SELECT is((SELECT permissions FROM public.server_roles WHERE id = 'd4330000-0000-0000-0000-0000000000b2'),
          4294967300, 'a preference that is no mask names bits 0 to 31');
SELECT set_config('request.headers', '', true);
UPDATE public.server_roles SET color = '#112233' WHERE id = 'd4330000-0000-0000-0000-0000000000b2';
SELECT is((SELECT permissions FROM public.server_roles WHERE id = 'd4330000-0000-0000-0000-0000000000b2'),
          4294967300, 'a write that leaves permissions out leaves them');

SELECT tests.clear_authentication();

-- Federation and RPCs write whole masks.
SET LOCAL ROLE service_role;
UPDATE public.server_roles SET permissions = 4 WHERE id = 'd4330000-0000-0000-0000-0000000000b2';
UPDATE public.channel_permission_overrides SET allow_permissions = 4294967296, deny_permissions = 4
 WHERE id = 'd4330000-0000-0000-0000-0000000000b3';
UPDATE public.channel_permission_overrides SET allow_permissions = 4, deny_permissions = 0
 WHERE id = 'd4330000-0000-0000-0000-0000000000b3';
RESET ROLE;
SELECT is((SELECT permissions FROM public.server_roles WHERE id = 'd4330000-0000-0000-0000-0000000000b2'),
          4::bigint, 'the service role replaces a role''s whole mask');
SELECT is((SELECT allow_permissions || '/' || deny_permissions FROM public.channel_permission_overrides
            WHERE id = 'd4330000-0000-0000-0000-0000000000b3'),
          '4/0', 'and an override''s');

-- A moderator who does not hold MANAGE_THREADS cannot grant it by naming it.
INSERT INTO public.server_roles (id, server_id, name, position, permissions) VALUES
  ('d4330000-0000-0000-0000-0000000000b5', '55555555-0000-0000-0000-000000000005', 'Role managers', 9, 8);
INSERT INTO public.user_roles (user_id, role_id, server_id)
VALUES ('22222222-0000-0000-0000-000000000002', 'd4330000-0000-0000-0000-0000000000b5', '55555555-0000-0000-0000-000000000005');
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT set_config('request.headers', '{"prefer": "harmony-permission-bits=8589934591"}', true);
SELECT throws_ok(
    $q$UPDATE public.server_roles SET permissions = 4294967304 WHERE id = 'd4330000-0000-0000-0000-0000000000b2'$q$,
    '42501', 'Cannot grant MANAGE_THREADS without holding it', 'a named bit is checked against the caller''s own');
SELECT set_config('request.headers', '', true);
UPDATE public.server_roles SET permissions = 8 WHERE id = 'd4330000-0000-0000-0000-0000000000b2';
SELECT tests.clear_authentication();
SELECT is((SELECT permissions FROM public.server_roles WHERE id = 'd4330000-0000-0000-0000-0000000000b2'),
          8::bigint, 'a role manager''s save without the preference stores the bits it names');

-- ---------------------------------------------------------------------------
-- save_forum_tags: only the tags p_removed names are deleted.
-- ---------------------------------------------------------------------------
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT set_config('t.tagged', (public.create_forum_post(
    'd4330000-0000-0000-0000-0000000000f1', 'Tagged post',
    ARRAY['d4330000-0000-0000-0000-0000000000a3', 'd4330000-0000-0000-0000-0000000000a1']::uuid[],
    '{"content": [{"type": "text", "text": "tagged"}]}'::jsonb) ->> 'thread_id'), true);
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');

SELECT is((SELECT count(*)::int FROM pg_proc WHERE proname = 'save_forum_tags' AND pronamespace = 'public'::regnamespace),
          1, 'save_forum_tags has one signature');
SELECT is(
    (SELECT array_agg(name ORDER BY position) FROM public.save_forum_tags('d4330000-0000-0000-0000-0000000000f1', '[]')),
    ARRAY['question', 'solved', 'bug'], 'an empty list deletes no tag');
SELECT is((SELECT count(*)::int FROM pg_locks l
            WHERE l.locktype = 'advisory' AND l.pid = pg_backend_pid() AND l.objsubid = 1
              AND ((l.classid::bigint << 32) | l.objid::bigint)
                  = (hashtext('forum_tags:d4330000-0000-0000-0000-0000000000f1')::bigint & x'FFFFFFFFFFFFFFFF'::bigint)),
          1, 'the save holds the forum''s tag lock, as bot_save_forum_tag');

-- A list read before 'bug' and 'solved' were added: it names 'question' and adds a tag.
SELECT is(
    (SELECT array_agg(name ORDER BY position) FROM public.save_forum_tags('d4330000-0000-0000-0000-0000000000f1',
        '[{"name": "new one", "emoji": "✨"},
          {"id": "d4330000-0000-0000-0000-0000000000a1", "name": "questions"}]')),
    ARRAY['new one', 'questions', 'solved', 'bug'], 'tags the list does not name follow it, in their order');
SELECT is((SELECT array_agg(position ORDER BY position) FROM public.forum_tags
            WHERE channel_id = 'd4330000-0000-0000-0000-0000000000f1'),
          ARRAY[0, 1, 2, 3], 'positions run without gaps');
SELECT is((SELECT moderated FROM public.forum_tags WHERE id = 'd4330000-0000-0000-0000-0000000000a2'),
          true, 'and keep their fields');
SELECT is((SELECT applied_tags FROM public.threads WHERE id = current_setting('t.tagged')::uuid),
          ARRAY['d4330000-0000-0000-0000-0000000000a3', 'd4330000-0000-0000-0000-0000000000a1']::uuid[],
          'a post keeps the tags the list did not name');

SELECT throws_ok(
    $q$SELECT public.save_forum_tags('d4330000-0000-0000-0000-0000000000f1',
         '[{"id": "d4330000-0000-0000-0000-0000000000a1", "name": "BUG"}]')$q$,
    '22023', 'FORUM_TAG_DUPLICATE', 'a listed name equal to an unlisted tag''s is refused');
SELECT throws_ok(
    $q$SELECT public.save_forum_tags('d4330000-0000-0000-0000-0000000000f1',
         (SELECT jsonb_agg(jsonb_build_object('name', 't' || g)) FROM generate_series(1, 17) g))$q$,
    '22023', 'FORUM_TAGS_LIMIT', 'the limit of 20 counts the tags the list does not name');
SELECT lives_ok(
    $q$SELECT public.save_forum_tags('d4330000-0000-0000-0000-0000000000f1',
         (SELECT jsonb_agg(jsonb_build_object('name', 't' || g)) FROM generate_series(1, 16) g))$q$,
    'sixteen more tags fit beside four');
SELECT is((SELECT count(*)::int FROM public.forum_tags WHERE channel_id = 'd4330000-0000-0000-0000-0000000000f1'),
          20, 'the forum holds twenty');

-- Removal names the tag.
SELECT tests.clear_authentication();
INSERT INTO public.channels (id, server_id, name, type)
VALUES ('d4330000-0000-0000-0000-0000000000f2', '55555555-0000-0000-0000-000000000005', 'other', 15);
INSERT INTO public.forum_tags (id, channel_id, name) VALUES
    ('d4330000-0000-0000-0000-0000000000a9', 'd4330000-0000-0000-0000-0000000000f2', 'elsewhere');
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT is(
    (SELECT count(*)::int FROM public.save_forum_tags('d4330000-0000-0000-0000-0000000000f1', '[]',
        ARRAY['d4330000-0000-0000-0000-0000000000a3', 'd4330000-0000-0000-0000-0000000000a9']::uuid[])),
    19, 'a removed tag is deleted, alone');
SELECT is((SELECT count(*)::int FROM public.forum_tags WHERE id = 'd4330000-0000-0000-0000-0000000000a9'),
          1, 'a tag of another forum is not');
SELECT is((SELECT applied_tags FROM public.threads WHERE id = current_setting('t.tagged')::uuid),
          ARRAY['d4330000-0000-0000-0000-0000000000a1']::uuid[], 'the removed tag leaves its posts');
SELECT is(
    (SELECT array_agg(name ORDER BY position) FROM public.save_forum_tags('d4330000-0000-0000-0000-0000000000f2',
        '[{"id": "d4330000-0000-0000-0000-0000000000a9", "name": "kept"}, {"name": "added"}]',
        ARRAY['d4330000-0000-0000-0000-0000000000a9']::uuid[])),
    ARRAY['kept', 'added'], 'a tag both removed and listed is added again');
SELECT isnt((SELECT id FROM public.forum_tags WHERE channel_id = 'd4330000-0000-0000-0000-0000000000f2' AND name = 'kept'),
            'd4330000-0000-0000-0000-0000000000a9'::uuid, 'under a new id');

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT throws_ok(
    $q$SELECT public.save_forum_tags('d4330000-0000-0000-0000-0000000000f1', '[]',
         ARRAY['d4330000-0000-0000-0000-0000000000a1']::uuid[])$q$,
    '42501', NULL, 'a member removes no tag');
SELECT tests.clear_authentication();
SELECT is((SELECT count(*)::int FROM public.forum_tags WHERE id = 'd4330000-0000-0000-0000-0000000000a1'),
          1, 'the tag is still there');

SELECT * FROM finish();
ROLLBACK;
