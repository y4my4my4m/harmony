-- batch/1.9.10 verification fixes.
--   delete_thread_messages: a post's notice goes only with that post; outside a forum a thread
--     that goes with its parent message leaves its replies in the channel; a thread's messages go
--     in one DELETE that broadcasts and federates nothing per message.
--   apply_forum_thread_rules: a client's own thread insert, the first statement of its
--     transaction to run the rule.
--   stamp_thread_state_change: a change of auto_archive_duration alone.
--   keep_unnamed_permission_bits: a save without the harmony-permission-bits preference (a client
--     before 1.9.10) moves MANAGE_THREADS with MANAGE_CHANNELS.
--   execute_channel_webhook: AutoMod judges a new post's title.
--   Templates (20261203100003): the _high fields; a 1.9.10 export passes 1.9.9's
--     server_template_canonical.
--
-- Fixture server_1: alice owns it, bob is a member, mallory is not. Channel general. Added here:
--   forum help438 d4380000…f1, channel mod-log438 d4380000…f2, a remote member of
--   remote438.example, a user bot of alice's, roles d4380000…01xx.
--
-- queue_federation_job is replaced for the transaction with a recorder into tests.fed_jobs:
-- pg_notify delivers only at commit and every file rolls back.
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(49);

-- ---------------------------------------------------------------------------
-- A client's thread insert runs the forum rules as the writer. PostgreSQL checks EXECUTE on a
-- function when an expression calling it is first built in the transaction, so this is the
-- first statement here to fire a_threads_forum_rules.
-- ---------------------------------------------------------------------------
INSERT INTO public.messages (id, channel_id, user_id, content) VALUES
  ('d4380000-0000-0000-0000-000000000001', '66666666-0000-0000-0000-000000000006',
   '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"a thread starts here"}]');
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT lives_ok(
    $q$INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by)
       VALUES ('d4380000-0000-0000-0000-0000000000a1', '66666666-0000-0000-0000-000000000006',
               'd4380000-0000-0000-0000-000000000001', 'Direct', '22222222-0000-0000-0000-000000000002')$q$,
    'a member''s own thread insert passes the forum rules');
SELECT tests.clear_authentication();

-- ---------------------------------------------------------------------------
-- THREAD_UPDATE stamps a change of archive duration.
-- ---------------------------------------------------------------------------
UPDATE public.threads SET auto_archive_duration = 60 WHERE id = 'd4380000-0000-0000-0000-0000000000a1';
SELECT ok((SELECT state_changed_at IS NOT NULL FROM public.threads WHERE id = 'd4380000-0000-0000-0000-0000000000a1'),
          'a change of archive duration alone stamps the thread');
SELECT set_config('t.stamp', (SELECT state_changed_at::text FROM public.threads
                               WHERE id = 'd4380000-0000-0000-0000-0000000000a1'), true) IS NOT NULL;
UPDATE public.threads SET auto_archive_duration = 60 WHERE id = 'd4380000-0000-0000-0000-0000000000a1';
SELECT is((SELECT state_changed_at::text FROM public.threads WHERE id = 'd4380000-0000-0000-0000-0000000000a1'),
          current_setting('t.stamp'), 'the same duration again stamps nothing');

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

CREATE FUNCTION pg_temp.h(p_token text) RETURNS text LANGUAGE sql IMMUTABLE AS $fn$
  SELECT encode(extensions.digest(convert_to(p_token, 'UTF8'), 'sha256'), 'hex')
$fn$;
-- channel_id/thread_id/is_deleted of a message, thread_id 'top level' when NULL.
CREATE FUNCTION pg_temp.placed(p_id uuid) RETURNS text LANGUAGE sql STABLE AS $fn$
  SELECT channel_id::text || '/' || COALESCE(thread_id::text, 'top level') || '/' || is_deleted::text
    FROM public.messages WHERE id = p_id
$fn$;

UPDATE public.server_automod_settings SET enabled = false WHERE server_id = '55555555-0000-0000-0000-000000000005';
INSERT INTO public.channels (id, server_id, name, type) VALUES
  ('d4380000-0000-0000-0000-0000000000f1', '55555555-0000-0000-0000-000000000005', 'help438', 15),
  ('d4380000-0000-0000-0000-0000000000f2', '55555555-0000-0000-0000-000000000005', 'mod-log438', 0);

-- ---------------------------------------------------------------------------
-- A thread parented on another post's notice (a remote member's stub) goes alone.
-- ---------------------------------------------------------------------------
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT set_config('t.p1', public.create_forum_post('d4380000-0000-0000-0000-0000000000f1', 'First post', '{}',
    '{"content": [{"type": "text", "text": "starter one"}]}'::jsonb)::text, true) IS NOT NULL;
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
INSERT INTO public.messages (id, channel_id, thread_id, user_id, content) VALUES
  ('d4380000-0000-0000-0000-000000000011', 'd4380000-0000-0000-0000-0000000000f1',
   (current_setting('t.p1')::jsonb ->> 'thread_id')::uuid,
   '11111111-0000-0000-0000-000000000001', '[{"type":"text","text":"reply to one"}]');
SELECT tests.clear_authentication();
SELECT set_config('t.n1', (SELECT parent_message_id::text FROM public.threads
                            WHERE id = (current_setting('t.p1')::jsonb ->> 'thread_id')::uuid), true) IS NOT NULL;

INSERT INTO public.profiles (id, username, display_name, domain, is_local, federated_id) VALUES
  ('d4380000-0000-0000-0000-0000000000e1', 'remote438', 'Remote', 'remote438.example', false,
   'https://remote438.example/users/remote438');
INSERT INTO public.user_servers (user_id, server_id, status, member_instance) VALUES
  ('d4380000-0000-0000-0000-0000000000e1', '55555555-0000-0000-0000-000000000005', 'accepted', 'remote438.example');
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by, ap_id, federation_status)
VALUES ('d4380000-0000-0000-0000-0000000000b1', 'd4380000-0000-0000-0000-0000000000f1', current_setting('t.n1')::uuid,
        'Thread', 'd4380000-0000-0000-0000-0000000000e1',
        'https://remote438.example/threads/d4380000-0000-0000-0000-0000000000b1', 'stub');
INSERT INTO public.messages (id, channel_id, thread_id, user_id, content, metadata) VALUES
  ('d4380000-0000-0000-0000-0000000000b2', 'd4380000-0000-0000-0000-0000000000f1', 'd4380000-0000-0000-0000-0000000000b1',
   'd4380000-0000-0000-0000-0000000000e1', '[{"type":"text","text":"stub message"}]',
   '{"federated": true, "ap_id": "https://remote438.example/messages/b2"}');

SET LOCAL ROLE service_role;
DELETE FROM public.threads WHERE id = 'd4380000-0000-0000-0000-0000000000b1';
RESET ROLE;
SELECT is((SELECT count(*)::int FROM public.threads WHERE id = (current_setting('t.p1')::jsonb ->> 'thread_id')::uuid),
          1, 'a thread parented on another post''s notice leaves that post when it goes');
SELECT is((SELECT count(*)::int FROM public.messages WHERE id = current_setting('t.n1')::uuid), 1, 'and its notice');
SELECT is((SELECT count(*)::int FROM public.messages
            WHERE thread_id = (current_setting('t.p1')::jsonb ->> 'thread_id')::uuid), 2,
          'and its starter and reply');
SELECT is((SELECT count(*)::int FROM public.messages WHERE id = 'd4380000-0000-0000-0000-0000000000b2'), 0,
          'its own message goes with it');

-- The server's owner: a post holding alice's reply is not its author's to delete.
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
DELETE FROM public.threads WHERE id = (current_setting('t.p1')::jsonb ->> 'thread_id')::uuid;
SELECT tests.clear_authentication();
SELECT is((SELECT count(*)::int FROM public.messages
            WHERE id IN (current_setting('t.n1')::uuid, 'd4380000-0000-0000-0000-000000000011',
                         (current_setting('t.p1')::jsonb #>> '{message,id}')::uuid)),
          0, 'a post deleted itself takes its own notice, starter and reply');

-- ---------------------------------------------------------------------------
-- A thread that goes with its parent message.
-- ---------------------------------------------------------------------------
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT set_config('t.p2', public.create_forum_post('d4380000-0000-0000-0000-0000000000f1', 'Second post', '{}',
    '{"content": [{"type": "text", "text": "starter two"}]}'::jsonb)::text, true) IS NOT NULL;
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
INSERT INTO public.messages (id, channel_id, thread_id, user_id, content) VALUES
  ('d4380000-0000-0000-0000-000000000021', 'd4380000-0000-0000-0000-0000000000f1',
   (current_setting('t.p2')::jsonb ->> 'thread_id')::uuid,
   '11111111-0000-0000-0000-000000000001', '[{"type":"text","text":"reply to two"}]');
SELECT tests.clear_authentication();
SET LOCAL ROLE service_role;
DELETE FROM public.messages
 WHERE id = (SELECT parent_message_id FROM public.threads WHERE id = (current_setting('t.p2')::jsonb ->> 'thread_id')::uuid);
RESET ROLE;
SELECT is((SELECT count(*)::int FROM public.threads WHERE id = (current_setting('t.p2')::jsonb ->> 'thread_id')::uuid)
          + (SELECT count(*)::int FROM public.messages
              WHERE id IN ('d4380000-0000-0000-0000-000000000021', (current_setting('t.p2')::jsonb #>> '{message,id}')::uuid)),
          0, 'a forum post goes with its hard-deleted notice, and takes its messages');

-- A user bot deleted: its messages cascade (messages_bot_id_fkey), the thread one of them started
-- with them.
INSERT INTO public.bots (id, username, display_name, owner_id, is_public, is_active) VALUES
  ('d4380000-0000-0000-0000-0000000000c1', 'relay438', 'Relay', '11111111-0000-0000-0000-000000000001', false, true);
INSERT INTO public.messages (id, channel_id, bot_id, content, metadata) VALUES
  ('d4380000-0000-0000-0000-0000000000c2', '66666666-0000-0000-0000-000000000006', 'd4380000-0000-0000-0000-0000000000c1',
   '[{"type":"text","text":"a bot starts a thread"}]', '{"bot": true}');
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by) VALUES
  ('d4380000-0000-0000-0000-0000000000c3', '66666666-0000-0000-0000-000000000006',
   'd4380000-0000-0000-0000-0000000000c2', 'Bot thread', NULL);
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
INSERT INTO public.messages (id, channel_id, thread_id, user_id, content) VALUES
  ('d4380000-0000-0000-0000-0000000000c4', '66666666-0000-0000-0000-000000000006', 'd4380000-0000-0000-0000-0000000000c3',
   '11111111-0000-0000-0000-000000000001', '[{"type":"text","text":"a member replies"}]');
SELECT tests.clear_authentication();
INSERT INTO public.messages (id, channel_id, thread_id, bot_id, content, metadata) VALUES
  ('d4380000-0000-0000-0000-0000000000c5', '66666666-0000-0000-0000-000000000006', 'd4380000-0000-0000-0000-0000000000c3',
   'd4380000-0000-0000-0000-0000000000c1', '[{"type":"text","text":"the bot replies"}]', '{"bot": true}');
SELECT lives_ok($q$DELETE FROM public.bots WHERE id = 'd4380000-0000-0000-0000-0000000000c1'$q$, 'a user bot is deleted');
SELECT is(pg_temp.placed('d4380000-0000-0000-0000-0000000000c4'),
          '66666666-0000-0000-0000-000000000006/top level/false',
          'a member''s reply in the thread its message started stays in the channel');
SELECT is((SELECT count(*)::int FROM public.messages
            WHERE id IN ('d4380000-0000-0000-0000-0000000000c2', 'd4380000-0000-0000-0000-0000000000c5'))
          + (SELECT count(*)::int FROM public.threads WHERE id = 'd4380000-0000-0000-0000-0000000000c3'),
          0, 'the bot''s messages and the thread go');

-- ---------------------------------------------------------------------------
-- A thread deleted on a federated host: one DELETE, quiet per message.
-- ---------------------------------------------------------------------------
UPDATE public.servers SET federation_enabled = true WHERE id = '55555555-0000-0000-0000-000000000005';
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT set_config('t.p3', public.create_forum_post('d4380000-0000-0000-0000-0000000000f1', 'Third post', '{}',
    '{"content": [{"type": "text", "text": "starter three"}]}'::jsonb) ->> 'thread_id', true) IS NOT NULL;
SELECT set_config('t.t3', public.create_channel_thread('66666666-0000-0000-0000-000000000006', 'Busy')::text, true) IS NOT NULL;
INSERT INTO public.messages (channel_id, thread_id, user_id, content)
SELECT 'd4380000-0000-0000-0000-0000000000f1', current_setting('t.p3')::uuid, '22222222-0000-0000-0000-000000000002',
       jsonb_build_array(jsonb_build_object('type', 'text', 'text', 'post reply ' || g))
  FROM generate_series(1, 3) g;
INSERT INTO public.messages (channel_id, thread_id, user_id, content)
SELECT '66666666-0000-0000-0000-000000000006', current_setting('t.t3')::uuid, '22222222-0000-0000-0000-000000000002',
       jsonb_build_array(jsonb_build_object('type', 'text', 'text', 'thread reply ' || g))
  FROM generate_series(1, 3) g;
SELECT tests.clear_authentication();

DELETE FROM tests.fed_jobs;
DELETE FROM realtime.messages;
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok(
    $q$DELETE FROM public.threads WHERE id IN (current_setting('t.p3')::uuid, current_setting('t.t3')::uuid)$q$,
    'the owner deletes a post and a thread on a federated server');
SELECT tests.clear_authentication();
SELECT is((SELECT count(*)::int FROM public.messages
            WHERE thread_id IN (current_setting('t.p3')::uuid, current_setting('t.t3')::uuid)), 0,
          'their messages are gone');
SELECT is((SELECT count(*)::int FROM realtime.messages WHERE event = 'message_event'), 0,
          'no message of theirs is broadcast');
SELECT is((SELECT count(*)::int FROM realtime.messages
            WHERE topic = 'server-structure:55555555-0000-0000-0000-000000000005'
              AND payload ->> 'type' = 'thread:delete'), 2,
          'each thread''s thread:delete stands for its messages');
SELECT is((SELECT array_agg(name ORDER BY seq) FROM tests.fed_jobs),
          ARRAY['federate-thread', 'federate-thread'], 'and each thread''s Delete is its one federation job');
SELECT is(COALESCE(current_setting('harmony.history_import', true), ''), '', 'the import flag is unset after');
INSERT INTO public.messages (channel_id, user_id, content) VALUES
  ('66666666-0000-0000-0000-000000000006', '22222222-0000-0000-0000-000000000002', '[{"type":"text","text":"after"}]');
SELECT is((SELECT count(*)::int FROM realtime.messages
            WHERE event = 'message_event' AND topic = 'channel-messages-66666666-0000-0000-0000-000000000006'),
          1, 'a later message of the transaction is broadcast');

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT set_config('t.t4', public.create_channel_thread('66666666-0000-0000-0000-000000000006', 'Imported')::text, true) IS NOT NULL;
SELECT tests.clear_authentication();
SELECT set_config('harmony.history_import', 'true', true) IS NOT NULL;
DELETE FROM public.threads WHERE id = current_setting('t.t4')::uuid;
SELECT is(current_setting('harmony.history_import', true), 'true', 'a thread deleted within an import leaves the flag set');
SELECT set_config('harmony.history_import', '', true) IS NOT NULL;
UPDATE public.servers SET federation_enabled = false WHERE id = '55555555-0000-0000-0000-000000000005';

-- ---------------------------------------------------------------------------
-- Saves without the harmony-permission-bits preference: MANAGE_THREADS (4294967296) follows
-- MANAGE_CHANNELS (4) where the save changes it. SEND_MESSAGES 4096, MANAGE_ROLES 8.
-- ---------------------------------------------------------------------------
INSERT INTO public.server_roles (id, server_id, name, position, permissions) VALUES
  ('d4380000-0000-0000-0000-000000000101', '55555555-0000-0000-0000-000000000005', 'Drop438', 3, 4294967300),
  ('d4380000-0000-0000-0000-000000000102', '55555555-0000-0000-0000-000000000005', 'Grant438', 3, 0),
  ('d4380000-0000-0000-0000-000000000103', '55555555-0000-0000-0000-000000000005', 'Split438', 3, 4),
  ('d4380000-0000-0000-0000-000000000104', '55555555-0000-0000-0000-000000000005', 'Both438', 3, 4294967300),
  ('d4380000-0000-0000-0000-000000000105', '55555555-0000-0000-0000-000000000005', 'Named438', 3, 4294967300),
  ('d4380000-0000-0000-0000-000000000106', '55555555-0000-0000-0000-000000000005', 'Managers438', 9, 12),
  ('d4380000-0000-0000-0000-000000000107', '55555555-0000-0000-0000-000000000005', 'Below438', 2, 0);
INSERT INTO public.channel_permission_overrides (id, channel_id, target_type, role_id, allow_permissions, deny_permissions) VALUES
  ('d4380000-0000-0000-0000-000000000111', '66666666-0000-0000-0000-000000000006', 'role',
   'd4380000-0000-0000-0000-000000000101', 4294967300, 0),
  ('d4380000-0000-0000-0000-000000000112', '66666666-0000-0000-0000-000000000006', 'role',
   'd4380000-0000-0000-0000-000000000102', 0, 4294967300),
  ('d4380000-0000-0000-0000-000000000113', '66666666-0000-0000-0000-000000000006', 'role',
   'd4380000-0000-0000-0000-000000000103', 4294967296, 0);
INSERT INTO public.user_roles (user_id, role_id, server_id) VALUES
  ('22222222-0000-0000-0000-000000000002', 'd4380000-0000-0000-0000-000000000106', '55555555-0000-0000-0000-000000000005');

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT set_config('request.headers', '', true) IS NOT NULL;
UPDATE public.server_roles SET permissions = 0 WHERE id = 'd4380000-0000-0000-0000-000000000101';
UPDATE public.server_roles SET permissions = 4 WHERE id = 'd4380000-0000-0000-0000-000000000102';
UPDATE public.server_roles SET permissions = 4100 WHERE id = 'd4380000-0000-0000-0000-000000000103';
UPDATE public.server_roles SET permissions = 4 WHERE id = 'd4380000-0000-0000-0000-000000000104';
UPDATE public.channel_permission_overrides SET allow_permissions = 0, deny_permissions = 4
 WHERE id = 'd4380000-0000-0000-0000-000000000111';
UPDATE public.channel_permission_overrides SET allow_permissions = 0, deny_permissions = 0
 WHERE id = 'd4380000-0000-0000-0000-000000000112';
UPDATE public.channel_permission_overrides SET allow_permissions = 0, deny_permissions = 4
 WHERE id = 'd4380000-0000-0000-0000-000000000113';
SELECT set_config('request.headers', '{"prefer": "harmony-permission-bits=8589934591"}', true) IS NOT NULL;
UPDATE public.server_roles SET permissions = 4294967296 WHERE id = 'd4380000-0000-0000-0000-000000000105';
SELECT set_config('request.headers', '', true) IS NOT NULL;
SELECT tests.clear_authentication();

SELECT is((SELECT permissions FROM public.server_roles WHERE id = 'd4380000-0000-0000-0000-000000000101'), 0::bigint,
          'a save that drops MANAGE_CHANNELS drops MANAGE_THREADS');
SELECT is((SELECT permissions FROM public.server_roles WHERE id = 'd4380000-0000-0000-0000-000000000102'), 4294967300,
          'one that grants MANAGE_CHANNELS grants MANAGE_THREADS');
SELECT is((SELECT permissions FROM public.server_roles WHERE id = 'd4380000-0000-0000-0000-000000000103'), 4100::bigint,
          'one that keeps MANAGE_CHANNELS keeps MANAGE_THREADS as stored: off');
SELECT is((SELECT permissions FROM public.server_roles WHERE id = 'd4380000-0000-0000-0000-000000000104'), 4294967300,
          'or on');
SELECT is((SELECT allow_permissions || '/' || deny_permissions FROM public.channel_permission_overrides
            WHERE id = 'd4380000-0000-0000-0000-000000000111'),
          '0/4294967300', 'an override moving MANAGE_CHANNELS from allow to deny moves MANAGE_THREADS with it');
SELECT is((SELECT allow_permissions || '/' || deny_permissions FROM public.channel_permission_overrides
            WHERE id = 'd4380000-0000-0000-0000-000000000112'),
          '0/0', 'and one dropping a deny of MANAGE_CHANNELS drops that of MANAGE_THREADS');
SELECT is((SELECT allow_permissions || '/' || deny_permissions FROM public.channel_permission_overrides
            WHERE id = 'd4380000-0000-0000-0000-000000000113'),
          '0/4294967300', 'a deny of MANAGE_CHANNELS takes MANAGE_THREADS out of the allow that kept it');
SELECT is((SELECT permissions FROM public.server_roles WHERE id = 'd4380000-0000-0000-0000-000000000105'), 4294967296,
          'a save naming bit 32 sets MANAGE_THREADS apart from MANAGE_CHANNELS');

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
UPDATE public.server_roles SET permissions = 4 WHERE id = 'd4380000-0000-0000-0000-000000000107';
SELECT tests.clear_authentication();
SELECT is((SELECT permissions FROM public.server_roles WHERE id = 'd4380000-0000-0000-0000-000000000107'), 4::bigint,
          'MANAGE_THREADS follows MANAGE_CHANNELS only from a writer who holds it');

-- ---------------------------------------------------------------------------
-- A webhook's forum post: AutoMod judges the title with the first message.
-- ---------------------------------------------------------------------------
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT public.update_server_automod_settings('55555555-0000-0000-0000-000000000005',
    '{"enabled": true, "exempt_bots": false, "alert_channel_id": "d4380000-0000-0000-0000-0000000000f2"}'::jsonb) IS NOT NULL;
SELECT public.upsert_server_automod_rule('55555555-0000-0000-0000-000000000005',
    '{"name": "Words438", "rule_type": "keyword", "config": {"keywords": ["forbidden"]},
      "actions": {"block": true, "alert": true}}'::jsonb) IS NOT NULL;
SELECT set_config('t.hook', public.create_channel_webhook('d4380000-0000-0000-0000-0000000000f1', 'Tracker')::text, true)
       IS NOT NULL;
SELECT tests.clear_authentication();

SELECT is(
    public.execute_channel_webhook((current_setting('t.hook')::jsonb ->> 'id')::uuid,
        pg_temp.h(current_setting('t.hook')::jsonb ->> 'token'), 'All clean here', p_thread_name => 'A forbidden title'),
    NULL, 'a webhook post whose title AutoMod blocks returns NULL');
SELECT is((SELECT count(*)::int FROM public.threads
            WHERE channel_id = 'd4380000-0000-0000-0000-0000000000f1' AND name = 'A forbidden title')
          + (SELECT count(*)::int FROM public.messages
              WHERE channel_id = 'd4380000-0000-0000-0000-0000000000f1' AND metadata ->> 'thread_name' = 'A forbidden title'),
          0, 'and opens no post');
SELECT is((SELECT array_agg(e.actions) FROM public.automod_events e
             JOIN public.channel_webhooks w ON w.bot_id = e.bot_id
            WHERE w.id = (current_setting('t.hook')::jsonb ->> 'id')::uuid AND e.rule_name = 'Words438'
              AND e.channel_id = 'd4380000-0000-0000-0000-0000000000f1'),
          ARRAY[ARRAY['alert', 'block']], 'its block is recorded');
SELECT is((SELECT count(*)::int FROM public.messages WHERE channel_id = 'd4380000-0000-0000-0000-0000000000f2'), 1,
          'and alerted');
SELECT is(COALESCE(current_setting('harmony.forum_starter', true), ''), '', 'the starter setting is cleared');
SELECT is(
    (public.execute_channel_webhook((current_setting('t.hook')::jsonb ->> 'id')::uuid,
        pg_temp.h(current_setting('t.hook')::jsonb ->> 'token'), 'All clean here', p_thread_name => 'A clean title')
     ->> 'thread_id') IS NOT NULL,
    true, 'a clean title opens its post');
SELECT is(COALESCE(current_setting('harmony.forum_starter', true), ''), '', 'and clears the starter setting');
UPDATE public.server_automod_settings SET enabled = false WHERE server_id = '55555555-0000-0000-0000-000000000005';

-- ---------------------------------------------------------------------------
-- Templates. 1.9.9's server_template_bits and server_template_canonical, as
-- 91520442c:db_schema/migrations/20261011000001_server_templates.sql defines them, under pg_temp
-- names: server_template_bits_199 reads permission_bit_names_199, 1.9.9's 32 names, and
-- server_template_canonical_199 calls server_template_bits_199.
-- ---------------------------------------------------------------------------
CREATE FUNCTION pg_temp.permission_bit_names_199()
RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$
    SELECT ARRAY[
        'ADMINISTRATOR','VIEW_CHANNEL','MANAGE_CHANNELS','MANAGE_ROLES',
        'MANAGE_EMOJIS','VIEW_AUDIT_LOG','MANAGE_WEBHOOKS','MANAGE_SERVER',
        'CREATE_INVITE','KICK_MEMBERS','BAN_MEMBERS','TIMEOUT_MEMBERS',
        'SEND_MESSAGES','SEND_MESSAGES_IN_THREADS','CREATE_PUBLIC_THREADS','CREATE_PRIVATE_THREADS',
        'EMBED_LINKS','ATTACH_FILES','ADD_REACTIONS','USE_EXTERNAL_EMOJIS',
        'MENTION_EVERYONE','MANAGE_MESSAGES','READ_MESSAGE_HISTORY','PIN_MESSAGES',
        'CONNECT','SPEAK','STREAM','MUTE_MEMBERS','DEAFEN_MEMBERS','MOVE_MEMBERS',
        'USE_SOUNDBOARD','USE_EXTERNAL_SOUNDS']
$$;

CREATE FUNCTION pg_temp.server_template_bits_199(p_value jsonb, p_path text)
RETURNS bigint
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    v_bits integer := array_length(pg_temp.permission_bit_names_199(), 1);
    v numeric;
BEGIN
    IF p_value IS NULL OR jsonb_typeof(p_value) = 'null' THEN
        RETURN 0;
    END IF;
    IF jsonb_typeof(p_value) = 'number'
       OR (jsonb_typeof(p_value) = 'string' AND (p_value #>> '{}') ~ '^[0-9]{1,19}$') THEN
        v := (p_value #>> '{}')::numeric;
        IF v = trunc(v) AND v BETWEEN 0 AND ((1::bigint << v_bits) - 1) THEN
            RETURN v::bigint;
        END IF;
    END IF;
    RAISE EXCEPTION 'TEMPLATE_INVALID: % is a permission mask of bits 0 to %', p_path, v_bits - 1
        USING ERRCODE = '22023';
END;
$$;

CREATE FUNCTION pg_temp.server_template_canonical_199(p_template jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    v_kinds jsonb := '{}'::jsonb;
    v_types jsonb := '{}'::jsonb;
    v_admin_ref text;
    v_default_ref text;
    v_server jsonb;
    v_item jsonb;
    v_sub jsonb;
    v_idx integer;
    v_sidx integer;
    v_path text;
    v_ref text;
    v_target text;
    v_color text;
    v_default boolean;
    v_admin boolean;
    v_seen jsonb;
    v_overrides jsonb;
    v_rules jsonb := '[]'::jsonb;
    v_roles jsonb := '[]'::jsonb;
    v_categories jsonb := '[]'::jsonb;
    v_channels jsonb := '[]'::jsonb;
    v_refs jsonb;
    v_exempt jsonb;
    v_settings jsonb;
    v_invite jsonb;
    v_text text;
    v_welcome jsonb;
    v_automod jsonb;
    v_automod_rules jsonb := '[]'::jsonb;
BEGIN
    IF p_template IS NULL OR jsonb_typeof(p_template) <> 'object' THEN
        RAISE EXCEPTION 'TEMPLATE_INVALID: a template is a JSON object' USING ERRCODE = '22023';
    END IF;
    IF octet_length(p_template::text) > 2000000 THEN
        RAISE EXCEPTION 'TEMPLATE_INVALID: a template is at most 2 MB' USING ERRCODE = '22023';
    END IF;
    IF p_template -> 'format' IS DISTINCT FROM '"harmony.server-template"'::jsonb THEN
        RAISE EXCEPTION 'TEMPLATE_INVALID: not a Harmony server template' USING ERRCODE = '22023';
    END IF;
    IF p_template -> 'version' IS DISTINCT FROM '1'::jsonb THEN
        RAISE EXCEPTION 'TEMPLATE_VERSION: template version % is not supported', p_template -> 'version'
            USING ERRCODE = '22023';
    END IF;

    -- Server ---------------------------------------------------------------
    v_server := COALESCE(public.server_template_json(p_template -> 'server', 'server', 'object', NULL), '{}'::jsonb);
    FOR v_item, v_idx IN
        SELECT e.value, e.ordinality - 1
          FROM jsonb_array_elements(COALESCE(
                   public.server_template_json(v_server -> 'rules', 'server.rules', 'array', 25), '[]'::jsonb))
               WITH ORDINALITY e
    LOOP
        v_rules := v_rules || to_jsonb(public.server_template_text(v_item, format('server.rules[%s]', v_idx), 500, true));
    END LOOP;

    -- Roles ----------------------------------------------------------------
    FOR v_item, v_idx IN
        SELECT e.value, e.ordinality - 1
          FROM jsonb_array_elements(COALESCE(
                   public.server_template_json(p_template -> 'roles', 'roles', 'array', 250), '[]'::jsonb))
               WITH ORDINALITY e
    LOOP
        v_path := format('roles[%s]', v_idx);
        IF jsonb_typeof(v_item) <> 'object' THEN
            RAISE EXCEPTION 'TEMPLATE_INVALID: % is an object', v_path USING ERRCODE = '22023';
        END IF;
        v_ref := public.server_template_ref(v_item -> 'ref', v_path || '.ref');
        IF v_kinds ? v_ref THEN
            RAISE EXCEPTION 'TEMPLATE_INVALID: ref "%" is used more than once', v_ref USING ERRCODE = '22023';
        END IF;
        v_kinds := v_kinds || jsonb_build_object(v_ref, 'role');

        v_default := public.server_template_bool(v_item -> 'is_default', v_path || '.is_default', false);
        v_admin := public.server_template_bool(v_item -> 'is_admin', v_path || '.is_admin', false);
        IF v_default AND v_admin THEN
            RAISE EXCEPTION 'TEMPLATE_INVALID: % is not both @everyone and the Admin role', v_path USING ERRCODE = '22023';
        END IF;
        IF v_default THEN
            IF v_default_ref IS NOT NULL THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: only one role is @everyone' USING ERRCODE = '22023';
            END IF;
            v_default_ref := v_ref;
        END IF;
        IF v_admin THEN
            IF v_admin_ref IS NOT NULL THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: only one role is the Admin role' USING ERRCODE = '22023';
            END IF;
            v_admin_ref := v_ref;
        END IF;

        v_color := public.server_template_text(v_item -> 'color', v_path || '.color', 9, false);
        IF v_color IS NOT NULL AND v_color !~ '^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$' THEN
            RAISE EXCEPTION 'TEMPLATE_INVALID: %.color is a hex color', v_path USING ERRCODE = '22023';
        END IF;

        v_roles := v_roles || jsonb_build_array(jsonb_build_object(
            'ref', v_ref,
            'name', public.server_template_text(v_item -> 'name', v_path || '.name', 100, true),
            'color', v_color,
            'position', public.server_template_int(v_item -> 'position', v_path || '.position', 0, -2147483647, 2147483647),
            'permissions', pg_temp.server_template_bits_199(v_item -> 'permissions', v_path || '.permissions')::text,
            'is_default', v_default,
            'is_admin', v_admin,
            'mentionable', public.server_template_bool(v_item -> 'mentionable', v_path || '.mentionable', true),
            'hoist', public.server_template_bool(v_item -> 'hoist', v_path || '.hoist', false),
            'unicode_emoji', public.server_template_text(v_item -> 'unicode_emoji', v_path || '.unicode_emoji', 64, false)));
    END LOOP;

    -- Categories -----------------------------------------------------------
    FOR v_item, v_idx IN
        SELECT e.value, e.ordinality - 1
          FROM jsonb_array_elements(COALESCE(
                   public.server_template_json(p_template -> 'categories', 'categories', 'array', 25), '[]'::jsonb))
               WITH ORDINALITY e
    LOOP
        v_path := format('categories[%s]', v_idx);
        IF jsonb_typeof(v_item) <> 'object' THEN
            RAISE EXCEPTION 'TEMPLATE_INVALID: % is an object', v_path USING ERRCODE = '22023';
        END IF;
        v_ref := public.server_template_ref(v_item -> 'ref', v_path || '.ref');
        IF v_kinds ? v_ref THEN
            RAISE EXCEPTION 'TEMPLATE_INVALID: ref "%" is used more than once', v_ref USING ERRCODE = '22023';
        END IF;
        v_kinds := v_kinds || jsonb_build_object(v_ref, 'category');
        v_categories := v_categories || jsonb_build_array(jsonb_build_object(
            'ref', v_ref,
            'name', public.server_template_text(v_item -> 'name', v_path || '.name', 100, true),
            'order', public.server_template_int(v_item -> 'order', v_path || '.order', 0, -2147483647, 2147483647)));
    END LOOP;

    -- Channels -------------------------------------------------------------
    FOR v_item, v_idx IN
        SELECT e.value, e.ordinality - 1
          FROM jsonb_array_elements(COALESCE(
                   public.server_template_json(p_template -> 'channels', 'channels', 'array', 100), '[]'::jsonb))
               WITH ORDINALITY e
    LOOP
        v_path := format('channels[%s]', v_idx);
        IF jsonb_typeof(v_item) <> 'object' THEN
            RAISE EXCEPTION 'TEMPLATE_INVALID: % is an object', v_path USING ERRCODE = '22023';
        END IF;
        v_ref := public.server_template_ref(v_item -> 'ref', v_path || '.ref');
        IF v_kinds ? v_ref THEN
            RAISE EXCEPTION 'TEMPLATE_INVALID: ref "%" is used more than once', v_ref USING ERRCODE = '22023';
        END IF;
        v_kinds := v_kinds || jsonb_build_object(v_ref, 'channel');
        v_types := v_types || jsonb_build_object(v_ref,
            public.server_template_int(v_item -> 'type', v_path || '.type', 0, 0, 1));

        v_target := NULL;
        IF jsonb_typeof(v_item -> 'category') IS DISTINCT FROM 'null' AND v_item ? 'category' THEN
            v_target := public.server_template_ref(v_item -> 'category', v_path || '.category');
            IF v_kinds ->> v_target IS DISTINCT FROM 'category' THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: %.category "%" names no category', v_path, v_target
                    USING ERRCODE = '22023';
            END IF;
        END IF;

        v_overrides := '[]'::jsonb;
        v_seen := '{}'::jsonb;
        FOR v_sub, v_sidx IN
            SELECT e.value, e.ordinality - 1
              FROM jsonb_array_elements(COALESCE(
                       public.server_template_json(v_item -> 'overrides', v_path || '.overrides', 'array', 250), '[]'::jsonb))
                   WITH ORDINALITY e
        LOOP
            IF jsonb_typeof(v_sub) <> 'object' THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: %.overrides[%] is an object', v_path, v_sidx USING ERRCODE = '22023';
            END IF;
            v_ref := public.server_template_ref(v_sub -> 'role', format('%s.overrides[%s].role', v_path, v_sidx));
            IF v_kinds ->> v_ref IS DISTINCT FROM 'role' THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: %.overrides[%].role "%" names no role', v_path, v_sidx, v_ref
                    USING ERRCODE = '22023';
            END IF;
            IF v_seen ? v_ref THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: % has more than one override for role "%"', v_path, v_ref
                    USING ERRCODE = '22023';
            END IF;
            v_seen := v_seen || jsonb_build_object(v_ref, true);
            v_overrides := v_overrides || jsonb_build_array(jsonb_build_object(
                'role', v_ref,
                'allow', pg_temp.server_template_bits_199(v_sub -> 'allow', format('%s.overrides[%s].allow', v_path, v_sidx))::text,
                'deny', pg_temp.server_template_bits_199(v_sub -> 'deny', format('%s.overrides[%s].deny', v_path, v_sidx))::text));
        END LOOP;

        v_channels := v_channels || jsonb_build_array(jsonb_build_object(
            'ref', v_item ->> 'ref',
            'name', public.server_template_text(v_item -> 'name', v_path || '.name', 100, true),
            'description', public.server_template_text(v_item -> 'description', v_path || '.description', 1024, false),
            'type', v_types -> (v_item ->> 'ref'),
            'order', public.server_template_int(v_item -> 'order', v_path || '.order', 0, -2147483647, 2147483647),
            'slowmode_seconds', public.server_template_int(v_item -> 'slowmode_seconds', v_path || '.slowmode_seconds', 0, 0, 21600),
            'category', v_target,
            'private', public.server_template_bool(v_item -> 'private', v_path || '.private', false),
            'overrides', v_overrides));
    END LOOP;

    -- Settings -------------------------------------------------------------
    v_settings := public.server_template_json(p_template -> 'settings', 'settings', 'object', NULL);
    IF v_settings IS NOT NULL THEN
        v_target := NULL;
        IF jsonb_typeof(v_settings -> 'default_role') IS DISTINCT FROM 'null' AND v_settings ? 'default_role' THEN
            v_target := public.server_template_ref(v_settings -> 'default_role', 'settings.default_role');
            IF v_kinds ->> v_target IS DISTINCT FROM 'role' THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: settings.default_role "%" names no role', v_target USING ERRCODE = '22023';
            END IF;
            IF v_target = v_admin_ref THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: the Admin role is not the default role' USING ERRCODE = '22023';
            END IF;
        END IF;

        v_ref := NULL;
        IF jsonb_typeof(v_settings -> 'system_channel') IS DISTINCT FROM 'null' AND v_settings ? 'system_channel' THEN
            v_ref := public.server_template_ref(v_settings -> 'system_channel', 'settings.system_channel');
            IF v_types -> v_ref IS DISTINCT FROM '0'::jsonb THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: settings.system_channel "%" names no text channel', v_ref
                    USING ERRCODE = '22023';
            END IF;
        END IF;

        v_text := COALESCE(public.server_template_text(v_settings -> 'default_message_notifications',
                                                       'settings.default_message_notifications', 16, false), 'mentions');
        IF v_text NOT IN ('all', 'mentions', 'none') THEN
            RAISE EXCEPTION 'TEMPLATE_INVALID: settings.default_message_notifications is all, mentions or none'
                USING ERRCODE = '22023';
        END IF;

        v_invite := COALESCE(public.server_template_json(v_settings -> 'invite_permissions',
                                                         'settings.invite_permissions', 'object', NULL), '{}'::jsonb);
        v_refs := '[]'::jsonb;
        FOR v_sub, v_sidx IN
            SELECT e.value, e.ordinality - 1
              FROM jsonb_array_elements(COALESCE(
                       public.server_template_json(v_invite -> 'allowed_roles', 'settings.invite_permissions.allowed_roles',
                                                   'array', 250), '[]'::jsonb))
                   WITH ORDINALITY e
        LOOP
            v_path := format('settings.invite_permissions.allowed_roles[%s]', v_sidx);
            IF v_kinds ->> public.server_template_ref(v_sub, v_path) IS DISTINCT FROM 'role' THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: % names no role', v_path USING ERRCODE = '22023';
            END IF;
            v_refs := v_refs || jsonb_build_array(v_sub);
        END LOOP;

        v_settings := jsonb_build_object(
            'default_role', v_target,
            'system_channel', v_ref,
            'system_messages_enabled', public.server_template_bool(v_settings -> 'system_messages_enabled',
                                                                   'settings.system_messages_enabled', true),
            'newcomer_alerts', public.server_template_bool(v_settings -> 'newcomer_alerts', 'settings.newcomer_alerts', NULL),
            'default_message_notifications', v_text,
            'invite_permissions', jsonb_build_object(
                'who_can_create', COALESCE(public.server_template_text(v_invite -> 'who_can_create',
                                           'settings.invite_permissions.who_can_create', 16, false), 'everyone'),
                'allowed_roles', v_refs,
                'default_expiration', public.server_template_int(v_invite -> 'default_expiration',
                                      'settings.invite_permissions.default_expiration', 1440, 0, 525600),
                'max_expiration', public.server_template_int(v_invite -> 'max_expiration',
                                  'settings.invite_permissions.max_expiration', 0, 0, 525600),
                'allow_temporary', public.server_template_bool(v_invite -> 'allow_temporary',
                                   'settings.invite_permissions.allow_temporary', true),
                'max_uses_limit', public.server_template_int(v_invite -> 'max_uses_limit',
                                  'settings.invite_permissions.max_uses_limit', 0, 0, 1000000)));
        IF v_settings #>> '{invite_permissions,who_can_create}' NOT IN ('everyone', 'roles', 'administrators') THEN
            RAISE EXCEPTION 'TEMPLATE_INVALID: settings.invite_permissions.who_can_create is everyone, roles or administrators'
                USING ERRCODE = '22023';
        END IF;
    END IF;

    -- Welcome screen -------------------------------------------------------
    v_welcome := public.server_template_json(p_template -> 'welcome', 'welcome', 'object', NULL);
    IF v_welcome IS NOT NULL THEN
        v_welcome := jsonb_build_object(
            'enabled', public.server_template_bool(v_welcome -> 'enabled', 'welcome.enabled', false),
            'message', COALESCE(public.server_template_text(v_welcome -> 'message', 'welcome.message', 2000, false), ''),
            'rules', COALESCE(public.server_template_json(v_welcome -> 'rules', 'welcome.rules', 'array', 20), '[]'::jsonb),
            'require_acceptance', public.server_template_bool(v_welcome -> 'require_acceptance',
                                                              'welcome.require_acceptance', false));
    END IF;

    -- AutoMod --------------------------------------------------------------
    v_automod := public.server_template_json(p_template -> 'automod', 'automod', 'object', NULL);
    IF v_automod IS NOT NULL THEN
        v_ref := NULL;
        IF jsonb_typeof(v_automod -> 'alert_channel') IS DISTINCT FROM 'null' AND v_automod ? 'alert_channel' THEN
            v_ref := public.server_template_ref(v_automod -> 'alert_channel', 'automod.alert_channel');
            IF v_types -> v_ref IS DISTINCT FROM '0'::jsonb THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: automod.alert_channel "%" names no text channel', v_ref
                    USING ERRCODE = '22023';
            END IF;
        END IF;

        FOR v_item, v_idx IN
            SELECT e.value, e.ordinality - 1
              FROM jsonb_array_elements(COALESCE(
                       public.server_template_json(v_automod -> 'rules', 'automod.rules', 'array', 25), '[]'::jsonb))
                   WITH ORDINALITY e
        LOOP
            v_path := format('automod.rules[%s]', v_idx);
            IF jsonb_typeof(v_item) <> 'object' THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: % is an object', v_path USING ERRCODE = '22023';
            END IF;

            v_exempt := '[]'::jsonb;
            FOR v_sub, v_sidx IN
                SELECT e.value, e.ordinality - 1
                  FROM jsonb_array_elements(COALESCE(
                           public.server_template_json(v_item -> 'exempt_roles', v_path || '.exempt_roles', 'array', 50),
                           '[]'::jsonb)) WITH ORDINALITY e
            LOOP
                IF v_kinds ->> public.server_template_ref(v_sub, format('%s.exempt_roles[%s]', v_path, v_sidx))
                   IS DISTINCT FROM 'role' THEN
                    RAISE EXCEPTION 'TEMPLATE_INVALID: %.exempt_roles[%] names no role', v_path, v_sidx
                        USING ERRCODE = '22023';
                END IF;
                v_exempt := v_exempt || jsonb_build_array(v_sub);
            END LOOP;

            v_refs := '[]'::jsonb;
            FOR v_sub, v_sidx IN
                SELECT e.value, e.ordinality - 1
                  FROM jsonb_array_elements(COALESCE(
                           public.server_template_json(v_item -> 'exempt_channels', v_path || '.exempt_channels', 'array', 100),
                           '[]'::jsonb)) WITH ORDINALITY e
            LOOP
                IF COALESCE(v_kinds ->> public.server_template_ref(v_sub, format('%s.exempt_channels[%s]', v_path, v_sidx)), '')
                   NOT IN ('channel', 'category') THEN
                    RAISE EXCEPTION 'TEMPLATE_INVALID: %.exempt_channels[%] names no channel or category', v_path, v_sidx
                        USING ERRCODE = '22023';
                END IF;
                v_refs := v_refs || jsonb_build_array(v_sub);
            END LOOP;

            v_automod_rules := v_automod_rules || jsonb_build_array(jsonb_build_object(
                'name', public.server_template_text(v_item -> 'name', v_path || '.name', 100, true),
                'rule_type', public.server_template_text(v_item -> 'rule_type', v_path || '.rule_type', 32, true),
                'enabled', public.server_template_bool(v_item -> 'enabled', v_path || '.enabled', true),
                'config', COALESCE(public.server_template_json(v_item -> 'config', v_path || '.config', 'object', NULL), '{}'::jsonb),
                'actions', COALESCE(public.server_template_json(v_item -> 'actions', v_path || '.actions', 'object', NULL), '{}'::jsonb),
                'exempt_roles', v_exempt,
                'exempt_channels', v_refs,
                'position', public.server_template_int(v_item -> 'position', v_path || '.position', v_idx, 0, 2147483647)));
        END LOOP;

        v_automod := jsonb_build_object(
            'enabled', public.server_template_bool(v_automod -> 'enabled', 'automod.enabled', true),
            'alert_channel', v_ref,
            'exempt_bots', public.server_template_bool(v_automod -> 'exempt_bots', 'automod.exempt_bots', true),
            'raid_settings', public.server_template_json(v_automod -> 'raid_settings', 'automod.raid_settings', 'object', NULL),
            'rules', v_automod_rules);
    END IF;

    RETURN jsonb_build_object(
        'server', jsonb_build_object(
            'description', public.server_template_text(v_server -> 'description', 'server.description', 500, false),
            'public', public.server_template_bool(v_server -> 'public', 'server.public', false),
            'allow_cross_server_emojis', public.server_template_bool(v_server -> 'allow_cross_server_emojis',
                                                                     'server.allow_cross_server_emojis', true),
            'rules', v_rules,
            'category', public.server_template_text(v_server -> 'category', 'server.category', 32, false)),
        'roles', v_roles,
        'categories', v_categories,
        'channels', v_channels,
        'settings', v_settings,
        'welcome', v_welcome,
        'automod', v_automod);
END;
$$;

-- Roles of a server as name:permissions, in position order.
CREATE FUNCTION pg_temp.role_bits(p_server uuid) RETURNS text[] LANGUAGE sql STABLE AS $fn$
  SELECT array_agg(name || ':' || permissions ORDER BY position, name)
    FROM public.server_roles WHERE server_id = p_server AND NOT is_default AND NOT is_admin
$fn$;
CREATE FUNCTION pg_temp.override_bits(p_server uuid) RETURNS text[] LANGUAGE sql STABLE AS $fn$
  SELECT array_agg(r.name || ':' || o.allow_permissions || '/' || o.deny_permissions ORDER BY r.name)
    FROM public.channel_permission_overrides o
    JOIN public.channels c ON c.id = o.channel_id
    JOIN public.server_roles r ON r.id = o.role_id
   WHERE c.server_id = p_server AND NOT r.is_default
$fn$;

SELECT tests.authenticate_as('cccccccc-0000-0000-0000-000000000003');
SELECT set_config('t.s1', public.create_server_from_template('Template438', '{
  "format": "harmony.server-template", "version": 1,
  "roles": [
    {"ref": "r1", "name": "Mods", "position": 1, "permissions": "4", "permissions_high": "4294967296"},
    {"ref": "r2", "name": "Leads", "position": 2, "permissions": "4", "permissions_high": "0"}],
  "channels": [
    {"ref": "ch1", "name": "general", "type": 0, "overrides": [
      {"role": "r1", "allow": "4", "allow_high": "4294967296", "deny": "0", "deny_high": "0"},
      {"role": "r2", "allow": "0", "allow_high": "0", "deny": "4", "deny_high": "0"}]}]
}'::jsonb)::text, true) IS NOT NULL;
SELECT set_config('t.tpl', public.export_server_template(current_setting('t.s1')::uuid)::text, true) IS NOT NULL;
SELECT tests.clear_authentication();

SELECT is(pg_temp.role_bits(current_setting('t.s1')::uuid), ARRAY['Mods:4294967300', 'Leads:4'],
          'a role takes the bits of permissions_high, and only those');
SELECT is(pg_temp.override_bits(current_setting('t.s1')::uuid), ARRAY['Leads:0/4', 'Mods:4294967300/0'],
          'and so does an override''s allow and deny');
SELECT is((SELECT array_agg(r ->> 'name' || ':' || (r ->> 'permissions') || '+' || (r ->> 'permissions_high')
                            ORDER BY (r ->> 'position')::int)
             FROM jsonb_array_elements(current_setting('t.tpl')::jsonb -> 'roles') r
            WHERE NOT (r ->> 'is_default')::boolean AND NOT (r ->> 'is_admin')::boolean),
          ARRAY['Mods:4+4294967296', 'Leads:4+0'], 'an export splits each mask at bit 32');
SELECT is((SELECT count(*)::int
             FROM jsonb_array_elements(current_setting('t.tpl')::jsonb -> 'roles') r
            WHERE (r ->> 'permissions')::numeric > 4294967295),
          0, 'and its masks hold bits 0 to 31');
SELECT is((SELECT (r ->> 'permissions') || '+' || (r ->> 'permissions_high')
             FROM jsonb_array_elements(current_setting('t.tpl')::jsonb -> 'roles') r WHERE (r ->> 'is_admin')::boolean),
          '4294967295+4294967296', 'the Admin role''s too');
SELECT lives_ok($q$SELECT pg_temp.server_template_canonical_199(current_setting('t.tpl')::jsonb)$q$,
                'a 1.9.10 export passes 1.9.9''s server_template_canonical');

SELECT tests.authenticate_as('cccccccc-0000-0000-0000-000000000003');
SELECT set_config('t.s2', public.create_server_from_template('Again438', current_setting('t.tpl')::jsonb)::text, true)
       IS NOT NULL;
SELECT tests.clear_authentication();
SELECT is(pg_temp.role_bits(current_setting('t.s2')::uuid), pg_temp.role_bits(current_setting('t.s1')::uuid),
          'an export imports with each role''s MANAGE_THREADS as exported');
SELECT is(pg_temp.override_bits(current_setting('t.s2')::uuid), pg_temp.override_bits(current_setting('t.s1')::uuid),
          'and each override''s');

-- A template exported before 1.9.10 has no _high field.
SELECT tests.authenticate_as('cccccccc-0000-0000-0000-000000000003');
SELECT set_config('t.s3', public.create_server_from_template('Old438', '{
  "format": "harmony.server-template", "version": 1,
  "roles": [
    {"ref": "r1", "name": "Mods", "position": 1, "permissions": "4100"},
    {"ref": "r2", "name": "Leads", "position": 2, "permissions": "4096"}],
  "channels": [
    {"ref": "ch1", "name": "general", "type": 0, "overrides": [
      {"role": "r1", "allow": "4", "deny": "0"},
      {"role": "r2", "allow": "0", "deny": "4"}]}]
}'::jsonb)::text, true) IS NOT NULL;
SELECT tests.clear_authentication();
SELECT is(pg_temp.role_bits(current_setting('t.s3')::uuid), ARRAY['Mods:4294971396', 'Leads:4096'],
          'a mask without permissions_high carries MANAGE_THREADS where it carries MANAGE_CHANNELS');
SELECT is(pg_temp.override_bits(current_setting('t.s3')::uuid), ARRAY['Leads:0/4294967300', 'Mods:4294967300/0'],
          'in an override''s allow and deny too');

SELECT is((public.server_template_canonical('{"format": "harmony.server-template", "version": 1,
             "roles": [{"ref": "r1", "name": "Later", "permissions": "4", "permissions_high": "1103806595072"}]}')
           #>> '{roles,0,permissions}'),
          '4294967300', 'a bit of permissions_high this instance does not name is dropped');
SELECT throws_ok(
    $q$SELECT public.server_template_canonical('{"format": "harmony.server-template", "version": 1,
         "roles": [{"ref": "r1", "name": "Bad", "permissions": "4", "permissions_high": "x"}]}')$q$,
    '22023', 'TEMPLATE_INVALID: roles[0].permissions_high is a permission mask', 'a malformed one is refused');

-- server_1 holds forum help438: 1.9.9 takes channel types 0 and 1.
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT set_config('t.forum_tpl', public.export_server_template('55555555-0000-0000-0000-000000000005')::text, true)
       IS NOT NULL;
SELECT tests.clear_authentication();
SELECT throws_like($q$SELECT pg_temp.server_template_canonical_199(current_setting('t.forum_tpl')::jsonb)$q$,
                   'TEMPLATE_INVALID: channels[%].type %', 'a template with a forum is refused by 1.9.9');

SELECT * FROM finish();
ROLLBACK;
