-- trigger_queue_thread_federation after 20261203100001_forum_channels.sql: which thread writes
-- queue a federate-thread job, and whom an update job names as its actor.
--
-- Fixture server_1 is hosted here: alice owns it, bob is a member. Channel general.
--   copy  e430…c0, a copy of https://host.test/servers/e430…c0, text channel e430…c1 and forum
--         e430…c2; alice and bob are members, hostuser is the remote profile
--         https://host.test/users/hostuser. An override allows alice MANAGE_THREADS in the
--         copy's forum.
--
-- A write with no JWT is the service role's: the federation backend applying what it received.
-- queue_federation_job is replaced for the transaction with a recorder into tests.fed_jobs:
-- pg_notify delivers only at commit and every file rolls back.
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(34);

CREATE TABLE tests.fed_jobs (name text, data jsonb);
CREATE OR REPLACE FUNCTION public.queue_federation_job(
    p_job_name text, p_job_data jsonb, p_priority integer DEFAULT 5,
    p_retry_limit integer DEFAULT 5, p_expire_in_seconds integer DEFAULT 3600)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp
AS $fn$
BEGIN
  INSERT INTO tests.fed_jobs VALUES (p_job_name, p_job_data);
  RETURN gen_random_uuid();
END;
$fn$;

-- federate-thread jobs of a thread, as 'type' or 'type:relay', in queue order, then forgotten.
CREATE OR REPLACE FUNCTION pg_temp.jobs(p_id uuid) RETURNS text
LANGUAGE plpgsql AS $fn$
DECLARE
  v_out text;
BEGIN
  SELECT COALESCE(string_agg((data ->> 'type') || CASE WHEN data ->> 'relay' = 'true' THEN ':relay' ELSE '' END,
                             ',' ORDER BY ctid), '')
    INTO v_out
    FROM tests.fed_jobs WHERE name = 'federate-thread' AND data ->> 'thread_id' = p_id::text;
  DELETE FROM tests.fed_jobs WHERE name = 'federate-thread' AND data ->> 'thread_id' = p_id::text;
  RETURN v_out;
END;
$fn$;

-- The actor of the one update job of a thread, then forgotten; 'none' for a job naming nobody.
CREATE OR REPLACE FUNCTION pg_temp.actor(p_id uuid) RETURNS text
LANGUAGE plpgsql AS $fn$
DECLARE
  v_out text;
BEGIN
  SELECT string_agg(COALESCE(data ->> 'actor', 'none'), ',')
    INTO v_out
    FROM tests.fed_jobs
   WHERE name = 'federate-thread' AND data ->> 'type' = 'update' AND data ->> 'thread_id' = p_id::text;
  DELETE FROM tests.fed_jobs WHERE name = 'federate-thread' AND data ->> 'thread_id' = p_id::text;
  RETURN v_out;
END;
$fn$;

UPDATE public.server_automod_settings SET enabled = false WHERE server_id = '55555555-0000-0000-0000-000000000005';

INSERT INTO public.profiles (id, username, display_name, domain, is_local, federated_id) VALUES
  ('e4300000-0000-0000-0000-0000000000e1', 'hostuser', 'Host User', 'host.test', false,
   'https://host.test/users/hostuser');
INSERT INTO public.servers (id, name, owner, is_local_server, federation_enabled, ap_id, host_domain,
                            federation_domain, federation_inbox_url) VALUES
  ('e4300000-0000-0000-0000-0000000000c0', 'Copy 430', 'e4300000-0000-0000-0000-0000000000e1', false, true,
   'https://host.test/servers/e4300000-0000-0000-0000-0000000000c0', 'host.test', 'host.test',
   'https://host.test/servers/e4300000-0000-0000-0000-0000000000c0/inbox');
INSERT INTO public.user_servers (user_id, server_id, status, member_instance) VALUES
  ('11111111-0000-0000-0000-000000000001', 'e4300000-0000-0000-0000-0000000000c0', 'accepted', 'localhost'),
  ('22222222-0000-0000-0000-000000000002', 'e4300000-0000-0000-0000-0000000000c0', 'accepted', 'localhost'),
  ('e4300000-0000-0000-0000-0000000000e1', 'e4300000-0000-0000-0000-0000000000c0', 'accepted', 'host.test'),
  ('e4300000-0000-0000-0000-0000000000e1', '55555555-0000-0000-0000-000000000005', 'accepted', 'host.test');
INSERT INTO public.channels (id, server_id, name, type, is_remote, ap_id) VALUES
  ('e4300000-0000-0000-0000-0000000000c1', 'e4300000-0000-0000-0000-0000000000c0', 'general', 0, true,
   'https://host.test/servers/e4300000-0000-0000-0000-0000000000c0/channels/e4300000-0000-0000-0000-0000000000c1'),
  ('e4300000-0000-0000-0000-0000000000c2', 'e4300000-0000-0000-0000-0000000000c0', 'help', 15, true,
   'https://host.test/servers/e4300000-0000-0000-0000-0000000000c0/channels/e4300000-0000-0000-0000-0000000000c2');
-- VIEW_CHANNEL (bit 1) and MANAGE_THREADS (bit 32).
INSERT INTO public.channel_permission_overrides (channel_id, target_type, user_id, allow_permissions, deny_permissions) VALUES
  ('e4300000-0000-0000-0000-0000000000c2', 'user', '11111111-0000-0000-0000-000000000001', 2 + (1::bigint << 32), 0);

-- Parents: a message in each text channel, a notice in the copy's forum.
INSERT INTO public.messages (id, channel_id, user_id, content, metadata) VALUES
  ('e4300000-0000-0000-0000-0000000000a1', 'e4300000-0000-0000-0000-0000000000c1',
   'e4300000-0000-0000-0000-0000000000e1', '[{"type":"text","text":"on the copy"}]',
   '{"federated":true,"ap_id":"https://host.test/messages/e4300000-0000-0000-0000-0000000000a1"}');
INSERT INTO public.messages (id, channel_id, content, is_system, metadata) VALUES
  ('e4300000-0000-0000-0000-0000000000a2', 'e4300000-0000-0000-0000-0000000000c2',
   '[{"type":"text","text":"started a thread"}]', true, '{"type":"thread_created","standalone":true}');

-- ---------------------------------------------------------------------------
-- Hosted here: a thread no profile opened.
-- ---------------------------------------------------------------------------
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by) VALUES
  ('e4300000-0000-0000-0000-000000000001', '66666666-0000-0000-0000-000000000006',
   '88888888-0000-0000-0000-000000000008', 'Bot thread, federation off', NULL);
SELECT is(pg_temp.jobs('e4300000-0000-0000-0000-000000000001'), '',
          'a thread no profile opened queues nothing while its server does not federate');
SELECT is((SELECT federation_status FROM public.threads WHERE id = 'e4300000-0000-0000-0000-000000000001'),
          'skipped', 'and is marked skipped');
UPDATE public.threads SET name = 'renamed' WHERE id = 'e4300000-0000-0000-0000-000000000001';
SELECT is(pg_temp.jobs('e4300000-0000-0000-0000-000000000001'), '',
          'nor does a change to a thread of a server that does not federate');

UPDATE public.servers SET federation_enabled = true WHERE id = '55555555-0000-0000-0000-000000000005';

INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by) VALUES
  ('e4300000-0000-0000-0000-000000000002', '66666666-0000-0000-0000-000000000006',
   '88888888-0000-0000-0000-000000000008', 'Bot thread', NULL);
SELECT is(pg_temp.jobs('e4300000-0000-0000-0000-000000000002'), 'create',
          'on a federated server hosted here a thread no profile opened queues its Create');
SELECT is((SELECT federation_status FROM public.threads WHERE id = 'e4300000-0000-0000-0000-000000000002'),
          'queued', 'and is marked queued');
UPDATE public.threads SET locked = true WHERE id = 'e4300000-0000-0000-0000-000000000002';
SELECT is(pg_temp.jobs('e4300000-0000-0000-0000-000000000002'), 'update', 'its lock queues an Update');
UPDATE public.threads SET federation_status = NULL WHERE id = 'e4300000-0000-0000-0000-000000000002';
UPDATE public.threads SET message_count = 3 WHERE id = 'e4300000-0000-0000-0000-000000000002';
SELECT is(pg_temp.jobs('e4300000-0000-0000-0000-000000000002'), '',
          'a write that changes no federated state queues nothing, also for a row with no status');

INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by) VALUES
  ('e4300000-0000-0000-0000-000000000003', 'e4300000-0000-0000-0000-0000000000c1',
   'e4300000-0000-0000-0000-0000000000a1', 'Bot thread on a copy', NULL);
SELECT is(pg_temp.jobs('e4300000-0000-0000-0000-000000000003'), '',
          'on a copy a thread no profile opened queues nothing');
UPDATE public.threads SET name = 'renamed on a copy' WHERE id = 'e4300000-0000-0000-0000-000000000003';
SELECT is(pg_temp.jobs('e4300000-0000-0000-0000-000000000003'), '', 'nor does a change to it');

-- ---------------------------------------------------------------------------
-- Hosted here: a thread another instance opened is relayed, also when it claims a stub.
-- ---------------------------------------------------------------------------
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by, ap_id) VALUES
  ('e4300000-0000-0000-0000-000000000004', '66666666-0000-0000-0000-000000000006',
   '88888888-0000-0000-0000-000000000008', 'From the peer', 'e4300000-0000-0000-0000-0000000000e1',
   'https://host.test/threads/e4300000-0000-0000-0000-000000000004');
SELECT is(pg_temp.jobs('e4300000-0000-0000-0000-000000000004'), 'create:relay',
          'a thread a member of another instance opened is relayed when stored');

INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by, ap_id, federation_status) VALUES
  ('e4300000-0000-0000-0000-000000000005', '66666666-0000-0000-0000-000000000006',
   '88888888-0000-0000-0000-000000000008', 'first message', 'e4300000-0000-0000-0000-0000000000e1',
   'https://host.test/threads/e4300000-0000-0000-0000-000000000005', 'stub');
UPDATE public.threads SET message_count = 1, archived = false WHERE id = 'e4300000-0000-0000-0000-000000000005';
SELECT is(pg_temp.jobs('e4300000-0000-0000-0000-000000000005'), '', 'a stub queues nothing');
UPDATE public.threads SET name = 'The real title', federation_status = 'synced'
 WHERE id = 'e4300000-0000-0000-0000-000000000005';
SELECT is(pg_temp.jobs('e4300000-0000-0000-0000-000000000005'), 'create:relay',
          'the ChatThread that claims a stub queues the relay of its Create');
UPDATE public.threads SET name = 'Renamed by its creator' WHERE id = 'e4300000-0000-0000-0000-000000000005';
SELECT is(pg_temp.jobs('e4300000-0000-0000-0000-000000000005'), 'update',
          'a later change the host applied queues the Group''s Update for the copies');

-- ---------------------------------------------------------------------------
-- A copy: what the host sent is not sent back.
-- ---------------------------------------------------------------------------
-- bob's own thread in the copy.
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by) VALUES
  ('e4300000-0000-0000-0000-000000000010', 'e4300000-0000-0000-0000-0000000000c1',
   'e4300000-0000-0000-0000-0000000000a1', 'Bob thread', '22222222-0000-0000-0000-000000000002');
SELECT is(pg_temp.jobs('e4300000-0000-0000-0000-000000000010'), 'create',
          'a local member''s thread in a copy queues its Create for the host');

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT lives_ok(
    $q$UPDATE public.threads SET name = 'Bob renamed it' WHERE id = 'e4300000-0000-0000-0000-000000000010'$q$,
    'bob renames his thread');
SELECT tests.clear_authentication();
SELECT is(pg_temp.actor('e4300000-0000-0000-0000-000000000010'), '22222222-0000-0000-0000-000000000002',
          'which queues an Update naming bob as its actor');

SET LOCAL ROLE service_role;
UPDATE public.threads SET locked = true, name = 'Locked by the host'
 WHERE id = 'e4300000-0000-0000-0000-000000000010';
RESET ROLE;
SELECT is((SELECT locked FROM public.threads WHERE id = 'e4300000-0000-0000-0000-000000000010'), true,
          'the Group''s Update of bob''s thread is applied by the service role');
SELECT is(pg_temp.jobs('e4300000-0000-0000-0000-000000000010'), '',
          'and queues nothing: the host''s state is not sent back');

SET LOCAL ROLE service_role;
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by, ap_id, federation_status) VALUES
  ('e4300000-0000-0000-0000-000000000011', 'e4300000-0000-0000-0000-0000000000c1',
   'e4300000-0000-0000-0000-0000000000a1', 'first message', 'e4300000-0000-0000-0000-0000000000e1',
   'https://host.test/threads/e4300000-0000-0000-0000-000000000011', 'stub');
UPDATE public.threads SET name = 'Claimed', federation_status = 'synced'
 WHERE id = 'e4300000-0000-0000-0000-000000000011';
RESET ROLE;
SELECT is(pg_temp.jobs('e4300000-0000-0000-0000-000000000011'), '',
          'a stub claimed on a copy queues nothing');

-- ---------------------------------------------------------------------------
-- A copy: a caller's change of someone else's post names the caller.
-- ---------------------------------------------------------------------------
INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by, ap_id) VALUES
  ('e4300000-0000-0000-0000-000000000020', 'e4300000-0000-0000-0000-0000000000c2',
   'e4300000-0000-0000-0000-0000000000a2', 'Host user asks', 'e4300000-0000-0000-0000-0000000000e1',
   'https://host.test/threads/e4300000-0000-0000-0000-000000000020');
SELECT is(pg_temp.jobs('e4300000-0000-0000-0000-000000000020'), '',
          'a post the host sent queues nothing on the copy');

-- A copy grants member bits only (get_user_permissions, 20261027200001): no MANAGE_THREADS,
-- whatever its overrides say.
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT throws_ok(
    $q$SELECT public.set_forum_post_pinned('e4300000-0000-0000-0000-000000000020', true)$q$,
    NULL, NULL, 'a member of a copy pins nobody''s post there');
UPDATE public.threads SET name = 'taken' WHERE id = 'e4300000-0000-0000-0000-000000000020';
SELECT tests.clear_authentication();
SELECT is((SELECT name FROM public.threads WHERE id = 'e4300000-0000-0000-0000-000000000020'), 'Host user asks',
          'nor renames it');
SELECT is(pg_temp.jobs('e4300000-0000-0000-0000-000000000020'), '', 'and nothing is queued');

-- A definer function writing for its caller: alice's JWT, the role left as it is.
SELECT set_config('request.jwt.claims', '{"sub":"aaaaaaaa-0000-0000-0000-000000000001"}', true);
SELECT set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000001', true);
UPDATE public.threads SET pinned = true WHERE id = 'e4300000-0000-0000-0000-000000000020';
SELECT tests.clear_authentication();
SELECT is(pg_temp.actor('e4300000-0000-0000-0000-000000000020'), '11111111-0000-0000-0000-000000000001',
          'a caller''s own change of someone else''s post queues an Update naming the caller');
SELECT is((SELECT federation_status FROM public.threads WHERE id = 'e4300000-0000-0000-0000-000000000020'),
          'synced', 'the post stays one the host sent');

SET LOCAL ROLE service_role;
UPDATE public.threads SET pinned = false, locked = true WHERE id = 'e4300000-0000-0000-0000-000000000020';
RESET ROLE;
SELECT is(pg_temp.jobs('e4300000-0000-0000-0000-000000000020'), '',
          'the Group''s Update of the post, applied by the service role, queues nothing');

-- ---------------------------------------------------------------------------
-- A copy: a reply reopening a thread and the idle sweep name nobody.
-- ---------------------------------------------------------------------------
SET LOCAL ROLE service_role;
UPDATE public.threads SET locked = false, archived = true WHERE id = 'e4300000-0000-0000-0000-000000000010';
UPDATE public.threads SET locked = false, archived = true WHERE id = 'e4300000-0000-0000-0000-000000000020';
RESET ROLE;
DELETE FROM tests.fed_jobs;

-- alice's JWT, the role left as it is: the write the reply triggers runs as the handler's owner.
SELECT set_config('request.jwt.claims', '{"sub":"aaaaaaaa-0000-0000-0000-000000000001"}', true);
SELECT set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000001', true);
INSERT INTO public.messages (id, channel_id, thread_id, user_id, content) VALUES
  ('e4300000-0000-0000-0000-0000000000b1', 'e4300000-0000-0000-0000-0000000000c1', 'e4300000-0000-0000-0000-000000000010',
   '11111111-0000-0000-0000-000000000001', '[{"type":"text","text":"reopens bob''s thread"}]'),
  ('e4300000-0000-0000-0000-0000000000b2', 'e4300000-0000-0000-0000-0000000000c2', 'e4300000-0000-0000-0000-000000000020',
   '11111111-0000-0000-0000-000000000001', '[{"type":"text","text":"reopens the host user''s post"}]');
SELECT tests.clear_authentication();
SELECT is((SELECT count(*)::int FROM public.threads
            WHERE id IN ('e4300000-0000-0000-0000-000000000010', 'e4300000-0000-0000-0000-000000000020')
              AND archived IS FALSE),
          2, 'alice''s replies reopen both threads');
SELECT is(pg_temp.actor('e4300000-0000-0000-0000-000000000010'), 'none',
          'the reopening of bob''s thread queues an Update naming nobody: bob''s instance signs as bob');
SELECT is(pg_temp.jobs('e4300000-0000-0000-0000-000000000020'), '',
          'the reopening of the host user''s post queues nothing: the host reopens it on the reply');

-- Idle counts from the later of the last message and the last state change, and the replies above
-- reopened both; stamp_thread_state_change writes state_changed_at, so its trigger is off for this.
ALTER TABLE public.threads DISABLE TRIGGER zz_threads_state_changed;
UPDATE public.threads SET last_message_at = now() - interval '3 days', state_changed_at = now() - interval '3 days',
       auto_archive_duration = 1440
 WHERE id IN ('e4300000-0000-0000-0000-000000000010', 'e4300000-0000-0000-0000-000000000020');
ALTER TABLE public.threads ENABLE TRIGGER zz_threads_state_changed;
-- auto_archive_threads sweeps at most once a minute; pg_cron's thread-idle-sweep can run within that minute.
DELETE FROM public.thread_idle_sweep;
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok($q$SELECT public.auto_archive_threads()$q$, 'alice''s client runs the idle sweep');
SELECT tests.clear_authentication();
SELECT is((SELECT count(*)::int FROM public.threads
            WHERE id IN ('e4300000-0000-0000-0000-000000000010', 'e4300000-0000-0000-0000-000000000020')
              AND archived IS TRUE),
          2, 'which closes both idle threads');
SELECT is(pg_temp.actor('e4300000-0000-0000-0000-000000000010'), 'none',
          'the close of bob''s idle thread names nobody');
SELECT is(pg_temp.jobs('e4300000-0000-0000-0000-000000000020'), '',
          'the close of the host user''s idle post queues nothing');

-- bob closes his own thread while it is not idle: his act.
SET LOCAL ROLE service_role;
UPDATE public.threads SET archived = false, last_message_at = now() WHERE id = 'e4300000-0000-0000-0000-000000000010';
RESET ROLE;
DELETE FROM tests.fed_jobs;
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
UPDATE public.threads SET archived = true, archived_at = now() WHERE id = 'e4300000-0000-0000-0000-000000000010';
SELECT tests.clear_authentication();
SELECT is(pg_temp.actor('e4300000-0000-0000-0000-000000000010'), '22222222-0000-0000-0000-000000000002',
          'bob closing his own active thread names bob');

SELECT * FROM finish();
ROLLBACK;
