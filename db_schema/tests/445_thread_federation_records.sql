-- Records the federation worker reads for threads of servers hosted here, and Drive links named
-- by id:
--   20261214200002_thread_federation_records.sql  held_chat_thread_creates names the stored
--                                          Creates of a ChatThread by its id, whoever signed
--                                          them; federation_deleted_thread_messages holds the
--                                          messages a deleted thread took with it
--   20261213100001_federation_drive_links.sql  a /drive/file/<id> link carries no file open to
--                                          anyone with its link: only a share with the room
--
-- Fixture server_1 (alice owns it, bob a member, #general). Added here:
--   carol445  a member of server_1 on remote445.example
--   forum     f4450000…f1
--
-- queue_federation_job is replaced for the transaction with a recorder: pg_notify delivers only
-- at commit and every file rolls back.
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(23);

CREATE OR REPLACE FUNCTION public.queue_federation_job(
    p_job_name text, p_job_data jsonb, p_priority integer DEFAULT 5,
    p_retry_limit integer DEFAULT 5, p_expire_in_seconds integer DEFAULT 3600)
RETURNS uuid LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp
AS $fn$ SELECT gen_random_uuid() $fn$;

CREATE FUNCTION pg_temp.plan_of(p_query text) RETURNS SETOF text LANGUAGE plpgsql AS
  $$ DECLARE l text; BEGIN FOR l IN EXECUTE 'EXPLAIN ' || p_query LOOP RETURN NEXT l; END LOOP; END $$;

UPDATE public.servers SET federation_enabled = true WHERE id = '55555555-0000-0000-0000-000000000005';
UPDATE public.server_automod_settings SET enabled = false WHERE server_id = '55555555-0000-0000-0000-000000000005';

INSERT INTO public.profiles (id, username, display_name, is_local, domain, federated_id, inbox_url)
VALUES ('f4450000-0000-0000-0000-000000000001', 'carol445', 'Carol', false, 'remote445.example',
        'https://remote445.example/users/carol445', 'https://remote445.example/users/carol445/inbox');
INSERT INTO public.user_servers (user_id, server_id, status, member_instance)
VALUES ('f4450000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'accepted', 'remote445.example');
INSERT INTO public.channels (id, server_id, name, type)
VALUES ('f4450000-0000-0000-0000-0000000000f1', '55555555-0000-0000-0000-000000000005', 'help445', 15);

-- ---------------------------------------------------------------------------
-- held_chat_thread_creates
-- ---------------------------------------------------------------------------
CREATE FUNCTION pg_temp.activity(p_id text, p_type text, p_actor text, p_object jsonb, p_at timestamptz)
RETURNS void LANGUAGE sql AS $fn$
  INSERT INTO public.ap_activities (ap_id, ap_type, actor_ap_id, activity_data, status, is_local, created_at)
  VALUES (p_id, p_type, p_actor,
          jsonb_build_object('id', p_id, 'type', p_type, 'actor', p_actor, 'object', p_object),
          'processed', false, p_at)
$fn$;
SELECT pg_temp.activity('https://remote445.example/activities/1', 'Create', 'https://remote445.example/users/carol445',
       '{"type": "ChatThread", "id": "https://remote445.example/threads/t1", "name": "first"}', now() - interval '2 minutes');
SELECT pg_temp.activity('https://remote445.example/activities/2', 'Create', 'https://remote445.example/users/dave445',
       '{"type": "ChatThread", "id": "https://remote445.example/threads/t1", "name": "second"}', now() - interval '1 minute');
SELECT pg_temp.activity('https://remote445.example/activities/3', 'Update', 'https://remote445.example/users/carol445',
       '{"type": "ChatThread", "id": "https://remote445.example/threads/t1"}', now());
SELECT pg_temp.activity('https://remote445.example/activities/4', 'Create', 'https://remote445.example/users/carol445',
       '{"type": "Note", "id": "https://remote445.example/threads/t1"}', now());
SELECT pg_temp.activity('https://remote445.example/activities/5', 'Create', 'https://remote445.example/users/carol445',
       '{"type": "ChatThread", "id": "https://remote445.example/threads/t2"}', now());

SELECT is((SELECT string_agg(h.actor_ap_id || ' ' || (h.activity_data -> 'object' ->> 'name'), ', ')
             FROM public.held_chat_thread_creates('https://remote445.example/threads/t1') h),
          'https://remote445.example/users/dave445 second, https://remote445.example/users/carol445 first',
          'the Creates of a ChatThread, whoever signed them, newest first; no Update, no other type, no other thread');
SELECT is((SELECT count(*)::int FROM public.held_chat_thread_creates('https://remote445.example/threads/none')), 0,
          'none for a thread no Create named');
SELECT ok(has_function_privilege('service_role', 'public.held_chat_thread_creates(text)', 'EXECUTE')
          AND NOT has_function_privilege('authenticated', 'public.held_chat_thread_creates(text)', 'EXECUTE')
          AND NOT has_function_privilege('anon', 'public.held_chat_thread_creates(text)', 'EXECUTE'),
          'only the service role executes held_chat_thread_creates');
SELECT is((SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_ap_activities_chat_thread_create'),
          'CREATE INDEX idx_ap_activities_chat_thread_create ON public.ap_activities USING btree ((((activity_data -> ''object''::text) ->> ''id''::text))) WHERE ((ap_type = ''Create''::text) AND (((activity_data -> ''object''::text) ->> ''type''::text) = ''ChatThread''::text))',
          'ChatThread Creates are indexed by their object id');
SET LOCAL enable_seqscan = off;
SELECT ok(EXISTS (
    SELECT 1 FROM (SELECT pg_temp.plan_of(replace(
        (SELECT p.prosrc FROM pg_proc p WHERE p.oid = 'public.held_chat_thread_creates(text)'::regprocedure),
        'p_thread_ap_id', $$'https://remote445.example/threads/t1'$$)) AS line) p
     WHERE p.line LIKE '%idx_ap_activities_chat_thread_create%'),
    'the lookup reads idx_ap_activities_chat_thread_create');
RESET enable_seqscan;

-- ---------------------------------------------------------------------------
-- federation_deleted_thread_messages
-- ---------------------------------------------------------------------------
CREATE FUNCTION pg_temp.captured(p_thread uuid) RETURNS text LANGUAGE sql STABLE AS $fn$
  SELECT COALESCE((SELECT string_agg(e ->> 'id' || '=' || COALESCE(e ->> 'ap_id', '-'), ' ' ORDER BY o)
                     FROM public.federation_deleted_thread_messages r,
                          jsonb_array_elements(r.messages) WITH ORDINALITY AS x(e, o)
                    WHERE r.thread_id = p_thread), 'none')
$fn$;
-- A post carol445 opened on her instance: its notice and the thread.
CREATE FUNCTION pg_temp.post(p_thread uuid, p_notice uuid) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
    INSERT INTO public.messages (id, channel_id, content, is_system, metadata)
    VALUES (p_notice, 'f4450000-0000-0000-0000-0000000000f1', '[{"type":"text","text":"started a thread"}]', true,
            jsonb_build_object('type', 'thread_created', 'thread_id', p_thread, 'thread_name', 'Asks', 'standalone', true));
    INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by, ap_id, federation_status)
    VALUES (p_thread, 'f4450000-0000-0000-0000-0000000000f1', p_notice, 'Asks', 'f4450000-0000-0000-0000-000000000001',
            'https://remote445.example/threads/' || p_thread, 'synced');
END;
$fn$;
CREATE FUNCTION pg_temp.say(p_thread uuid, p_channel uuid, p_id uuid, p_user uuid, p_ap text, p_at timestamptz,
                            p_deleted boolean DEFAULT false)
RETURNS void LANGUAGE sql AS $fn$
  INSERT INTO public.messages (id, channel_id, thread_id, user_id, content, created_at, is_deleted, metadata)
  VALUES (p_id, p_channel, p_thread, p_user, '[{"type":"text","text":"words"}]', p_at, p_deleted,
          CASE WHEN p_ap IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('federated', true, 'ap_id', p_ap) END)
$fn$;

SELECT pg_temp.post('f4450000-0000-0000-0000-0000000000a1', 'f4450000-0000-0000-0000-0000000000b1');
SELECT pg_temp.say('f4450000-0000-0000-0000-0000000000a1', 'f4450000-0000-0000-0000-0000000000f1',
                   'f4450000-0000-0000-0000-0000000000c1', '11111111-0000-0000-0000-000000000001', NULL, now() - interval '3 minutes');
SELECT pg_temp.say('f4450000-0000-0000-0000-0000000000a1', 'f4450000-0000-0000-0000-0000000000f1',
                   'f4450000-0000-0000-0000-0000000000c2', 'f4450000-0000-0000-0000-000000000001',
                   'https://remote445.example/messages/c2', now() - interval '2 minutes');
SELECT pg_temp.say('f4450000-0000-0000-0000-0000000000a1', 'f4450000-0000-0000-0000-0000000000f1',
                   'f4450000-0000-0000-0000-0000000000c3', '11111111-0000-0000-0000-000000000001', NULL,
                   now() - interval '1 minute', true);
DELETE FROM public.threads WHERE id = 'f4450000-0000-0000-0000-0000000000a1';
SELECT is(pg_temp.captured('f4450000-0000-0000-0000-0000000000a1'),
          'f4450000-0000-0000-0000-0000000000c1=- f4450000-0000-0000-0000-0000000000c2=https://remote445.example/messages/c2',
          'a deleted post records each message it took, oldest first, with the id it arrived under; not one already deleted');
SELECT is((SELECT count(*)::int FROM public.messages WHERE thread_id = 'f4450000-0000-0000-0000-0000000000a1'
              OR id IN ('f4450000-0000-0000-0000-0000000000c1', 'f4450000-0000-0000-0000-0000000000c2')), 0,
          'read before its messages went with it');

-- A text channel thread deleted itself, and one that went with its parent message.
CREATE FUNCTION pg_temp.text_thread(p_thread uuid, p_parent uuid) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
    INSERT INTO public.messages (id, channel_id, user_id, content)
    VALUES (p_parent, '66666666-0000-0000-0000-000000000006', '11111111-0000-0000-0000-000000000001',
            '[{"type":"text","text":"a parent"}]');
    INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by)
    VALUES (p_thread, '66666666-0000-0000-0000-000000000006', p_parent, 'Text thread', '11111111-0000-0000-0000-000000000001');
    PERFORM pg_temp.say(p_thread, '66666666-0000-0000-0000-000000000006', gen_random_uuid(),
                        '22222222-0000-0000-0000-000000000002', NULL, now());
END;
$fn$;
SELECT pg_temp.text_thread('f4450000-0000-0000-0000-0000000000a2', 'f4450000-0000-0000-0000-0000000000b2');
DELETE FROM public.threads WHERE id = 'f4450000-0000-0000-0000-0000000000a2';
SELECT is((SELECT jsonb_array_length(messages) FROM public.federation_deleted_thread_messages
            WHERE thread_id = 'f4450000-0000-0000-0000-0000000000a2'), 1,
          'a text channel thread deleted itself records its message');
SELECT pg_temp.text_thread('f4450000-0000-0000-0000-0000000000a3', 'f4450000-0000-0000-0000-0000000000b3');
DELETE FROM public.messages WHERE id = 'f4450000-0000-0000-0000-0000000000b3';
SELECT ok(NOT EXISTS (SELECT 1 FROM public.threads WHERE id = 'f4450000-0000-0000-0000-0000000000a3'),
          'a thread goes with its parent message');
SELECT is(pg_temp.captured('f4450000-0000-0000-0000-0000000000a3'), 'none',
          'and records nothing: its messages stay in the channel');

-- A stub that held no message, a history import, and a server that does not federate.
INSERT INTO public.messages (id, channel_id, content, is_system, metadata)
VALUES ('f4450000-0000-0000-0000-0000000000b4', 'f4450000-0000-0000-0000-0000000000f1', '[{"type":"text","text":"started a thread"}]',
        true, '{"type": "thread_created", "thread_id": "f4450000-0000-0000-0000-0000000000a4"}');
INSERT INTO public.threads (id, channel_id, parent_message_id, name, ap_id, federation_status, message_count)
VALUES ('f4450000-0000-0000-0000-0000000000a4', 'f4450000-0000-0000-0000-0000000000f1', 'f4450000-0000-0000-0000-0000000000b4',
        'Thread', 'https://remote445.example/threads/f4450000-0000-0000-0000-0000000000a4', 'stub', 0);
DELETE FROM public.threads WHERE id = 'f4450000-0000-0000-0000-0000000000a4';
SELECT is(pg_temp.captured('f4450000-0000-0000-0000-0000000000a4'), 'none', 'a stub that held no message records nothing');

SELECT pg_temp.post('f4450000-0000-0000-0000-0000000000a5', 'f4450000-0000-0000-0000-0000000000b5');
SELECT pg_temp.say('f4450000-0000-0000-0000-0000000000a5', 'f4450000-0000-0000-0000-0000000000f1',
                   'f4450000-0000-0000-0000-0000000000c5', '11111111-0000-0000-0000-000000000001', NULL, now());
SELECT set_config('harmony.history_import', 'true', true);
DELETE FROM public.threads WHERE id = 'f4450000-0000-0000-0000-0000000000a5';
SELECT set_config('harmony.history_import', '', true);
SELECT is(pg_temp.captured('f4450000-0000-0000-0000-0000000000a5'), 'none', 'nor a thread a history import deletes');

SELECT pg_temp.post('f4450000-0000-0000-0000-0000000000a6', 'f4450000-0000-0000-0000-0000000000b6');
SELECT pg_temp.say('f4450000-0000-0000-0000-0000000000a6', 'f4450000-0000-0000-0000-0000000000f1',
                   'f4450000-0000-0000-0000-0000000000c6', '11111111-0000-0000-0000-000000000001', NULL, now());
UPDATE public.servers SET federation_enabled = false WHERE id = '55555555-0000-0000-0000-000000000005';
DELETE FROM public.threads WHERE id = 'f4450000-0000-0000-0000-0000000000a6';
UPDATE public.servers SET federation_enabled = true WHERE id = '55555555-0000-0000-0000-000000000005';
SELECT is(pg_temp.captured('f4450000-0000-0000-0000-0000000000a6'), 'none', 'nor a thread of a server that does not federate');

SELECT ok(NOT has_table_privilege('authenticated', 'public.federation_deleted_thread_messages', 'SELECT')
          AND NOT has_table_privilege('anon', 'public.federation_deleted_thread_messages', 'SELECT')
          AND has_table_privilege('service_role', 'public.federation_deleted_thread_messages', 'DELETE')
          AND NOT has_table_privilege('service_role', 'public.federation_deleted_thread_messages', 'INSERT'),
          'only the service role reads and removes the records');
SELECT is((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.federation_deleted_thread_messages'::regclass), true,
          'with row level security on');
SELECT is((SELECT array_agg(tgname::text ORDER BY tgname::text) FROM pg_trigger
            WHERE tgrelid = 'public.threads'::regclass AND tgname IN ('A_threads_capture_deleted_messages', 'A_threads_delete_messages')),
          ARRAY['A_threads_capture_deleted_messages', 'A_threads_delete_messages'],
          'the record is written by a trigger that sorts, and fires, before the messages go');

-- ---------------------------------------------------------------------------
-- federation_drive_link_files: a link by file id
-- ---------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public)
VALUES ('message_media', 'message_media', false)
ON CONFLICT (id) DO NOTHING;
INSERT INTO storage.objects (bucket_id, name, metadata, user_metadata)
SELECT 'message_media', 'u/aaaaaaaa-0000-0000-0000-000000000001/' || n,
       '{"size": 70, "mimetype": "image/png"}', jsonb_build_object('name', n)
  FROM unnest(ARRAY['open445.png', 'shared445.png']) n;
UPDATE public.drive_files f
   SET link_token = 'tok445-' || replace(split_part(f.path, '/', 3), '.png', '') || '-0123456789'
 WHERE f.path LIKE 'u/aaaaaaaa-0000-0000-0000-000000000001/%445.png';
CREATE FUNCTION pg_temp.file(p_name text) RETURNS public.drive_files LANGUAGE sql STABLE AS $fn$
  SELECT * FROM public.drive_files WHERE path = 'u/aaaaaaaa-0000-0000-0000-000000000001/' || p_name
$fn$;
CREATE FUNCTION pg_temp.files(p_channel uuid, p_conversation uuid, p_tokens text[], p_ids uuid[]) RETURNS text
LANGUAGE sql STABLE AS $fn$
  SELECT COALESCE(string_agg(split_part(r.path, '/', 3) || CASE WHEN r.server_share THEN '*' ELSE '' END, ','
                             ORDER BY split_part(r.path, '/', 3)), '')
    FROM public.federation_drive_link_files(p_channel, p_conversation, p_tokens, p_ids) r
$fn$;
-- Both open to anyone with their link; shared445.png also shared with #general.
INSERT INTO public.drive_shares (file_id, scope, token)
SELECT id, 'link', link_token FROM public.drive_files WHERE path LIKE 'u/aaaaaaaa-0000-0000-0000-000000000001/%445.png';
INSERT INTO public.drive_shares (file_id, scope, target_id)
VALUES ((pg_temp.file('shared445.png')).id, 'channel', '66666666-0000-0000-0000-000000000006');

SELECT is(pg_temp.files('66666666-0000-0000-0000-000000000006', NULL, NULL, ARRAY[(pg_temp.file('open445.png')).id]), '',
          'a channel message naming a file open to anyone with its link by id alone carries nothing');
SELECT is(pg_temp.files('66666666-0000-0000-0000-000000000006', NULL, ARRAY[(pg_temp.file('open445.png')).link_token], NULL),
          'open445.png', 'by its link token, the file');
SELECT is(pg_temp.files('66666666-0000-0000-0000-000000000006', NULL, NULL, ARRAY[(pg_temp.file('shared445.png')).id]),
          'shared445.png', 'by id, a file shared with the channel');
SELECT is(pg_temp.files(NULL, '77777777-0000-0000-0000-000000000007', NULL,
                        ARRAY[(pg_temp.file('open445.png')).id, (pg_temp.file('shared445.png')).id]), '',
          'a conversation naming public files by id alone carries nothing');
SELECT is(pg_temp.files(NULL, '77777777-0000-0000-0000-000000000007', ARRAY[(pg_temp.file('open445.png')).link_token], NULL),
          'open445.png', 'and by token, the file');
SELECT is((SELECT count(*)::int FROM pg_proc WHERE proname = 'federation_drive_link_files'
             AND pronamespace = 'public'::regnamespace), 1,
          'federation_drive_link_files has one signature, with no author');
SELECT ok(public.federation_media_access((pg_temp.file('shared445.png')).path, 'remote445.example'),
          'a file shared with the channel loads for an instance that receives it');

SELECT * FROM finish();
ROLLBACK;
