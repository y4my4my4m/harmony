-- Stub posts and Drive links of member instances:
--   20261212100003_forum_idle_unread.sql   a stub post counts toward its forum's unread state when
--                                          it settles holding a message, not on its insert
--   20261214100002_stub_thread_delete_quiet.sql  a stub dropped before it held a message leaves no
--                                          Delete; a thread's Delete names keeps_messages for one
--                                          that went with its parent outside a forum;
--                                          idx_threads_stub serves the worker's sweep of unsettled
--                                          forum posts
--   20261213100001_federation_drive_links.sql  federation_drive_link_files answers no file for an
--                                          author without ATTACH_FILES in the channel, and names
--                                          a file a server share alone admits
--
-- Fixture server_1: alice owns it, bob is a member. Added here:
--   carol439  a member of server_1 on remote439.example, denied ATTACH_FILES in #general
--   forum     f4390000…f1
--   Copy439   a server held as a copy, hosted by host439.example; bob a member, denied
--             ATTACH_FILES in its channel f4390000…c1
--
-- queue_federation_job is replaced for the transaction with a recorder into tests.fed_jobs:
-- pg_notify delivers only at commit and every file rolls back.
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(22);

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

UPDATE public.servers SET federation_enabled = true WHERE id = '55555555-0000-0000-0000-000000000005';
UPDATE public.server_automod_settings SET enabled = false WHERE server_id = '55555555-0000-0000-0000-000000000005';

INSERT INTO public.profiles (id, username, display_name, is_local, domain, federated_id, inbox_url)
VALUES ('f4390000-0000-0000-0000-000000000001', 'carol439', 'Carol', false, 'remote439.example',
        'https://remote439.example/users/carol439', 'https://remote439.example/users/carol439/inbox');
INSERT INTO public.user_servers (user_id, server_id, status, member_instance)
VALUES ('f4390000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'accepted', 'remote439.example');

INSERT INTO public.channels (id, server_id, name, type)
VALUES ('f4390000-0000-0000-0000-0000000000f1', '55555555-0000-0000-0000-000000000005', 'help', 15);

CREATE FUNCTION pg_temp.seq() RETURNS bigint LANGUAGE sql STABLE AS $fn$
  SELECT COALESCE((SELECT message_seq FROM public.message_heads
                    WHERE channel_id = 'f4390000-0000-0000-0000-0000000000f1'), 0)
$fn$;
CREATE FUNCTION pg_temp.thread_deletes(p_thread uuid) RETURNS integer LANGUAGE sql STABLE AS $fn$
  SELECT count(*)::int FROM tests.fed_jobs
   WHERE name = 'federate-thread' AND data ->> 'type' = 'delete' AND (data ->> 'thread_id')::uuid = p_thread
$fn$;
-- A stub of the forum as federation-backend opens it (threadStubs.ts openStubThread): its notice,
-- then the thread under carol439's ap_id.
CREATE FUNCTION pg_temp.stub(p_thread uuid, p_notice uuid) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
    INSERT INTO public.messages (id, channel_id, content, is_system, metadata)
    VALUES (p_notice, 'f4390000-0000-0000-0000-0000000000f1', '[{"type":"text","text":"started a thread"}]', true,
            jsonb_build_object('type', 'thread_created', 'thread_id', p_thread, 'thread_name', 'Thread',
                               'standalone', true, 'actor_id', 'f4390000-0000-0000-0000-000000000001'));
    INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by, ap_id, federation_status,
                                message_count, member_count)
    VALUES (p_thread, 'f4390000-0000-0000-0000-0000000000f1', p_notice, 'Thread',
            'f4390000-0000-0000-0000-000000000001', 'https://remote439.example/threads/' || p_thread, 'stub', 0, 0);
END;
$fn$;
CREATE FUNCTION pg_temp.first_message(p_thread uuid, p_id uuid) RETURNS void LANGUAGE sql AS $fn$
  INSERT INTO public.messages (id, channel_id, thread_id, user_id, content, federation_status, metadata)
  VALUES (p_id, 'f4390000-0000-0000-0000-0000000000f1', p_thread, 'f4390000-0000-0000-0000-000000000001',
          '[{"type":"text","text":"How do I export?"}]', 'completed',
          jsonb_build_object('federated', true, 'ap_id', 'https://remote439.example/messages/' || p_id))
$fn$;

-- ---------------------------------------------------------------------------
-- A stub post and the forum's unread state.
-- ---------------------------------------------------------------------------
SELECT set_config('t439.seq', pg_temp.seq()::text, true);
SELECT pg_temp.stub('f4390000-0000-0000-0000-0000000000a1', 'f4390000-0000-0000-0000-0000000000b1');
SELECT is(pg_temp.seq(), current_setting('t439.seq')::bigint, 'a stub post counts nothing when it opens');
SELECT pg_temp.first_message('f4390000-0000-0000-0000-0000000000a1', 'f4390000-0000-0000-0000-0000000000c1');
SELECT is(pg_temp.seq(), current_setting('t439.seq')::bigint, 'nor when its first message is stored, while a stub');
UPDATE public.threads SET name = 'How do I export?', federation_status = 'synced'
 WHERE id = 'f4390000-0000-0000-0000-0000000000a1';
SELECT is(pg_temp.seq(), current_setting('t439.seq')::bigint + 1, 'it counts once when it settles');
SELECT is((SELECT last_message_id FROM public.message_heads WHERE channel_id = 'f4390000-0000-0000-0000-0000000000f1'),
          'f4390000-0000-0000-0000-0000000000b1'::uuid, 'with its notice as the forum''s last message');
SELECT is((SELECT read_seq FROM public.unread_counts
            WHERE user_id = 'f4390000-0000-0000-0000-000000000001'
              AND channel_id = 'f4390000-0000-0000-0000-0000000000f1'),
          pg_temp.seq(), 'and its author is past it');
UPDATE public.threads SET federation_status = 'completed' WHERE id = 'f4390000-0000-0000-0000-0000000000a1';
SELECT is(pg_temp.seq(), current_setting('t439.seq')::bigint + 1, 'a later status change counts nothing');

-- A stub whose first message was refused, dropped as federation-backend drops it.
SELECT set_config('t439.seq', pg_temp.seq()::text, true);
DELETE FROM tests.fed_jobs;
SELECT pg_temp.stub('f4390000-0000-0000-0000-0000000000a2', 'f4390000-0000-0000-0000-0000000000b2');
DELETE FROM public.threads WHERE id = 'f4390000-0000-0000-0000-0000000000a2' AND message_count = 0;
SELECT is(pg_temp.seq(), current_setting('t439.seq')::bigint, 'a stub dropped without its message counts nothing');
SELECT is(pg_temp.thread_deletes('f4390000-0000-0000-0000-0000000000a2'), 0, 'and queues no Delete');
SELECT ok(NOT EXISTS (SELECT 1 FROM public.messages WHERE id = 'f4390000-0000-0000-0000-0000000000b2'),
          'its notice goes with it');

-- A post refused once its first message was stored: the message goes, then the stub.
SELECT pg_temp.stub('f4390000-0000-0000-0000-0000000000a3', 'f4390000-0000-0000-0000-0000000000b3');
SELECT pg_temp.first_message('f4390000-0000-0000-0000-0000000000a3', 'f4390000-0000-0000-0000-0000000000c3');
DELETE FROM public.messages WHERE id = 'f4390000-0000-0000-0000-0000000000c3';
DELETE FROM public.threads WHERE id = 'f4390000-0000-0000-0000-0000000000a3' AND federation_status = 'stub' AND message_count = 0;
SELECT ok(NOT EXISTS (SELECT 1 FROM public.threads WHERE id = 'f4390000-0000-0000-0000-0000000000a3'),
          'a refused post goes once its message has gone');
SELECT is(pg_temp.seq(), current_setting('t439.seq')::bigint, 'counting nothing');
SELECT is((SELECT count(*)::int FROM tests.fed_jobs
            WHERE name IN ('federate-thread', 'federate-channel-message-delete')
              AND (data ->> 'thread_id' = 'f4390000-0000-0000-0000-0000000000a3'
                   OR data ->> 'message_id' = 'f4390000-0000-0000-0000-0000000000c3')), 0,
          'and leaving no Delete of the post or its message');

-- A stub holding a message that was relayed: its Delete leaves.
SELECT pg_temp.stub('f4390000-0000-0000-0000-0000000000a4', 'f4390000-0000-0000-0000-0000000000b4');
SELECT pg_temp.first_message('f4390000-0000-0000-0000-0000000000a4', 'f4390000-0000-0000-0000-0000000000c4');
DELETE FROM public.threads WHERE id = 'f4390000-0000-0000-0000-0000000000a4';
SELECT is(pg_temp.thread_deletes('f4390000-0000-0000-0000-0000000000a4'), 1, 'a stub that held a message leaves its Delete');

-- keeps_messages of a thread's Delete.
CREATE FUNCTION pg_temp.keeps(p_thread uuid) RETURNS text LANGUAGE sql STABLE AS $fn$
  SELECT string_agg(data ->> 'keeps_messages', ',') FROM tests.fed_jobs
   WHERE name = 'federate-thread' AND data ->> 'type' = 'delete' AND (data ->> 'thread_id')::uuid = p_thread
$fn$;
CREATE FUNCTION pg_temp.text_thread(p_thread uuid, p_parent uuid) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
    INSERT INTO public.messages (id, channel_id, user_id, content)
    VALUES (p_parent, '66666666-0000-0000-0000-000000000006', '11111111-0000-0000-0000-000000000001',
            '[{"type":"text","text":"a parent"}]');
    INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by)
    VALUES (p_thread, '66666666-0000-0000-0000-000000000006', p_parent, 'Text thread', '11111111-0000-0000-0000-000000000001');
    INSERT INTO public.messages (channel_id, thread_id, user_id, content)
    VALUES ('66666666-0000-0000-0000-000000000006', p_thread, '22222222-0000-0000-0000-000000000002',
            '[{"type":"text","text":"a reply"}]');
END;
$fn$;
SELECT is(pg_temp.keeps('f4390000-0000-0000-0000-0000000000a4'), 'false', 'a forum post''s Delete names its messages as gone');
SELECT pg_temp.text_thread('f4390000-0000-0000-0000-0000000000e1', 'f4390000-0000-0000-0000-0000000000e2');
DELETE FROM public.threads WHERE id = 'f4390000-0000-0000-0000-0000000000e1';
SELECT is(pg_temp.keeps('f4390000-0000-0000-0000-0000000000e1'), 'false', 'so does a text channel thread deleted itself');
SELECT pg_temp.text_thread('f4390000-0000-0000-0000-0000000000e3', 'f4390000-0000-0000-0000-0000000000e4');
DELETE FROM public.messages WHERE id = 'f4390000-0000-0000-0000-0000000000e4';
SELECT is(pg_temp.keeps('f4390000-0000-0000-0000-0000000000e3'), 'true',
          'a text channel thread that went with its parent message names its messages as kept');

SELECT is((SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_threads_stub'),
          'CREATE INDEX idx_threads_stub ON public.threads USING btree (created_at) WHERE (federation_status = ''stub''::text)',
          'the stubs are indexed by age for the sweep of unsettled posts');

-- ---------------------------------------------------------------------------
-- federation_drive_link_files: the author's ATTACH_FILES, and server shares.
-- ---------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public)
VALUES ('message_media', 'message_media', false)
ON CONFLICT (id) DO NOTHING;
INSERT INTO storage.objects (bucket_id, name, metadata, user_metadata)
SELECT 'message_media', 'u/aaaaaaaa-0000-0000-0000-000000000001/' || n,
       '{"size": 70, "mimetype": "image/png"}', jsonb_build_object('name', n)
  FROM unnest(ARRAY['c439.png', 's439.png', 'p439.png', 'both439.png', 'copy439.png']) n;
UPDATE public.drive_files f
   SET link_token = 'tok439-' || replace(split_part(f.path, '/', 3), '.png', '') || '-0123456789'
 WHERE f.path LIKE 'u/aaaaaaaa-0000-0000-0000-000000000001/%439.png';
CREATE FUNCTION pg_temp.file(p_name text) RETURNS uuid LANGUAGE sql STABLE AS $fn$
  SELECT id FROM public.drive_files WHERE path = 'u/aaaaaaaa-0000-0000-0000-000000000001/' || p_name
$fn$;
CREATE FUNCTION pg_temp.files(p_channel uuid, p_conversation uuid, p_author uuid) RETURNS text LANGUAGE sql STABLE AS $fn$
  SELECT COALESCE(string_agg(split_part(r.path, '/', 3) || CASE WHEN r.server_share THEN '*' ELSE '' END, ','
                             ORDER BY split_part(r.path, '/', 3)), '')
    FROM public.federation_drive_link_files(
           p_channel, p_conversation,
           (SELECT array_agg(link_token) FROM public.drive_files WHERE link_token LIKE 'tok439-%'), NULL, p_author) r
$fn$;

INSERT INTO public.servers (id, name, owner, is_local_server, federation_inbox_url, ap_id)
VALUES ('f4390000-0000-0000-0000-0000000000c0', 'Copy439', '11111111-0000-0000-0000-000000000001', false,
        'https://host439.example/servers/abc/inbox', 'https://host439.example/servers/abc');
INSERT INTO public.channels (id, server_id, name, type)
VALUES ('f4390000-0000-0000-0000-0000000000c1', 'f4390000-0000-0000-0000-0000000000c0', 'mirror', 0);
INSERT INTO public.user_servers (user_id, server_id, status)
VALUES ('22222222-0000-0000-0000-000000000002', 'f4390000-0000-0000-0000-0000000000c0', 'accepted')
ON CONFLICT DO NOTHING;

INSERT INTO public.drive_shares (file_id, scope, target_id) VALUES
  (pg_temp.file('c439.png'), 'channel', '66666666-0000-0000-0000-000000000006'),
  (pg_temp.file('s439.png'), 'server', '55555555-0000-0000-0000-000000000005'),
  (pg_temp.file('both439.png'), 'server', '55555555-0000-0000-0000-000000000005'),
  (pg_temp.file('both439.png'), 'channel', '66666666-0000-0000-0000-000000000006'),
  (pg_temp.file('copy439.png'), 'server', 'f4390000-0000-0000-0000-0000000000c0');
INSERT INTO public.drive_shares (file_id, scope, token)
SELECT pg_temp.file('p439.png'), 'link', link_token FROM public.drive_files WHERE id = pg_temp.file('p439.png');

-- ATTACH_FILES is bit 17 of permission_bit_names().
INSERT INTO public.channel_permission_overrides (channel_id, target_type, role_id, user_id, allow_permissions, deny_permissions)
VALUES ('66666666-0000-0000-0000-000000000006', 'user', NULL, 'f4390000-0000-0000-0000-000000000001', 0, 131072);

SELECT is(pg_temp.files('66666666-0000-0000-0000-000000000006', NULL, '11111111-0000-0000-0000-000000000001'),
          'both439.png,c439.png,p439.png,s439.png*',
          'an author who may attach files carries the room''s files; one a server share alone admits is marked');
SELECT is(pg_temp.files('66666666-0000-0000-0000-000000000006', NULL, 'f4390000-0000-0000-0000-000000000001'), '',
          'an author denied ATTACH_FILES in the channel carries none: the links leave as links');
SELECT is(pg_temp.files('66666666-0000-0000-0000-000000000006', NULL, NULL),
          'both439.png,c439.png,p439.png,s439.png*', 'a message with no author (a bot, a webhook) is not checked');
SELECT is(pg_temp.files(NULL, '77777777-0000-0000-0000-000000000007', 'f4390000-0000-0000-0000-000000000001'),
          'p439.png', 'a conversation carries public files, whoever the author');

-- On a copy, the permissions this instance holds of it.
INSERT INTO public.channel_permission_overrides (channel_id, target_type, role_id, user_id, allow_permissions, deny_permissions)
VALUES ('f4390000-0000-0000-0000-0000000000c1', 'user', NULL, '22222222-0000-0000-0000-000000000002', 0, 131072);
SELECT is(pg_temp.files('f4390000-0000-0000-0000-0000000000c1', NULL, '22222222-0000-0000-0000-000000000002'), '',
          'a member of a copy denied ATTACH_FILES there carries none');

SELECT * FROM finish();
ROLLBACK;
