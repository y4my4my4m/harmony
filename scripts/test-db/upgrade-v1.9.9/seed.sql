-- Rows v1.9.9 accepts that later migrations read or rewrite (scripts/check-upgrade.sh). Fixed
-- uuids; assert.sql, stopped-20261203100001.sql and at-20261203100001.sql name them. Loaded as
-- supabase_admin into a database at v1.9.9.
--
--   s1  server hosted here, owner p1, member p2; s2 a copy of a remote server, member p3
--   roles of s1  r01 @everyone, r02 Admin (2^41 - 1), r03 MANAGE_CHANNELS, r04 bit 32 without
--                MANAGE_CHANNELS, r05 bit 32 alone, r06 MANAGE_CHANNELS and bit 40, r07 NULL,
--                r08 MANAGE_CHANNELS and bit 32; r21 to r27 colours as role editors before 1.3 and
--                bots stored them
--   roles of s2  r13 MANAGE_CHANNELS, r14 bit 32 without MANAGE_CHANNELS
--   c1  template: r03 allow MANAGE_CHANNELS | 16, r05 allow bit 32 alone
--   c2  template: r04 deny bit 32 alone, r01 deny MANAGE_CHANNELS, p2 allow bit 32 | 2048
--       Templates go through set_category_permissions as the owner; ch1, ch2, ch3 take them.
--   ch4 no category: r04 allow 2048 deny bit 32, r05 allow bit 32 alone, r03 allow MANAGE_CHANNELS,
--       r07 allow 0 deny 0
--   ch5 channel of the copy: r13 allow MANAGE_CHANNELS, r14 allow bit 32 alone
--   t1 thread with a NULL auto_archive_duration and two replies; t2 a closed standalone thread under
--   its notice; t3 a locked thread
--   presence: p1 status 2, p2 status 1, p3 status 3
\set ON_ERROR_STOP 1

SET session_replication_role = replica;

INSERT INTO auth.users (id, instance_id, aud, role, email) VALUES
  ('a0000000-0000-4000-8000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'owner@upgrade.invalid'),
  ('a0000000-0000-4000-8000-000000000002', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'member@upgrade.invalid');

INSERT INTO public.profiles (id, auth_user_id, username, display_name, domain, is_local, created_at) VALUES
  ('10000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'owner', 'Owner', 'localhost', true, now() - interval '3 hours'),
  ('10000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000002', 'member', 'Member', 'localhost', true, now() - interval '2 hours'),
  ('10000000-0000-4000-8000-000000000003', NULL, 'remote', 'Remote', 'remote.example', false, now() - interval '1 hour');

INSERT INTO public.servers (id, name, slug, owner, rules, is_local_server, federation_enabled, host_domain, ap_id) VALUES
  ('20000000-0000-4000-8000-000000000001', 'Hosted', 'hosted', '10000000-0000-4000-8000-000000000001', '[]', true, true, NULL, NULL),
  ('20000000-0000-4000-8000-000000000002', 'Copy', 'copy', NULL, '[]', false, true, 'remote.example', 'https://remote.example/servers/2');

INSERT INTO public.user_servers (user_id, server_id, status) VALUES
  ('10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'accepted'),
  ('10000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000001', 'accepted'),
  ('10000000-0000-4000-8000-000000000003', '20000000-0000-4000-8000-000000000002', 'accepted');

INSERT INTO public.server_roles (id, server_id, name, position, is_default, is_admin, permissions) VALUES
  ('30000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'everyone', 0, true, false, 3343872258),
  ('30000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000001', 'Admin', 99, false, true, 2199023255551),
  ('30000000-0000-4000-8000-000000000003', '20000000-0000-4000-8000-000000000001', 'Mod', 10, false, false, 4 | 8192 | 2 | 1024),
  ('30000000-0000-4000-8000-000000000004', '20000000-0000-4000-8000-000000000001', 'Helper', 9, false, false, 2 | 4096 | (1::bigint << 32)),
  ('30000000-0000-4000-8000-000000000005', '20000000-0000-4000-8000-000000000001', 'Only32', 8, false, false, 1::bigint << 32),
  ('30000000-0000-4000-8000-000000000006', '20000000-0000-4000-8000-000000000001', 'High', 7, false, false, 4 | 2 | (1::bigint << 40)),
  ('30000000-0000-4000-8000-000000000007', '20000000-0000-4000-8000-000000000001', 'Nullp', 6, false, false, NULL),
  ('30000000-0000-4000-8000-000000000008', '20000000-0000-4000-8000-000000000001', 'Mod32', 5, false, false, 4 | (1::bigint << 32)),
  ('30000000-0000-4000-8000-000000000011', '20000000-0000-4000-8000-000000000002', 'everyone', 0, true, false, 3343872258),
  ('30000000-0000-4000-8000-000000000013', '20000000-0000-4000-8000-000000000002', 'Mod', 10, false, false, 4 | 2),
  ('30000000-0000-4000-8000-000000000014', '20000000-0000-4000-8000-000000000002', 'Helper', 9, false, false, 2 | (1::bigint << 32));

INSERT INTO public.server_roles (id, server_id, name, position, is_default, is_admin, permissions, color) VALUES
  ('30000000-0000-4000-8000-000000000021', '20000000-0000-4000-8000-000000000001', 'Named', 4, false, false, 0, 'red'),
  ('30000000-0000-4000-8000-000000000022', '20000000-0000-4000-8000-000000000001', 'Rgb', 4, false, false, 0, 'rgb(255,0,0)'),
  ('30000000-0000-4000-8000-000000000023', '20000000-0000-4000-8000-000000000001', 'Bare', 4, false, false, 0, 'ff0000'),
  ('30000000-0000-4000-8000-000000000024', '20000000-0000-4000-8000-000000000001', 'Hsl', 4, false, false, 0, 'hsl(0,100%,50%)'),
  ('30000000-0000-4000-8000-000000000025', '20000000-0000-4000-8000-000000000001', 'Url', 4, false, false, 0, 'url(x)'),
  ('30000000-0000-4000-8000-000000000026', '20000000-0000-4000-8000-000000000001', 'Alpha', 4, false, false, 0, 'rgba(0, 0, 255, 0.5)'),
  ('30000000-0000-4000-8000-000000000027', '20000000-0000-4000-8000-000000000001', 'Hex', 4, false, false, 0, '#0F0');

INSERT INTO public.user_roles (user_id, role_id, server_id) VALUES
  ('10000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000001'),
  ('10000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000003', '20000000-0000-4000-8000-000000000001');

INSERT INTO public.channel_categories (id, server_id, name, "order") VALUES
  ('40000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'one', 1),
  ('40000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000001', 'two', 2);

INSERT INTO public.channels (id, server_id, category, name, type, "order", is_remote, ap_id, federation_status) VALUES
  ('50000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000001', 'general', 0, 1, false, NULL, 'pending'),
  ('50000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000002', 'staff', 0, 2, false, NULL, 'pending'),
  ('50000000-0000-4000-8000-000000000003', '20000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000001', 'voice', 2, 3, false, NULL, 'pending'),
  ('50000000-0000-4000-8000-000000000004', '20000000-0000-4000-8000-000000000001', NULL, 'loose', 0, 4, false, NULL, 'pending'),
  ('50000000-0000-4000-8000-000000000005', '20000000-0000-4000-8000-000000000002', NULL, 'remote', 0, 1, true, 'https://remote.example/channels/5', 'completed');

INSERT INTO public.channel_permission_overrides (channel_id, target_type, role_id, user_id, allow_permissions, deny_permissions) VALUES
  ('50000000-0000-4000-8000-000000000004', 'role', '30000000-0000-4000-8000-000000000004', NULL, 2048, 1::bigint << 32),
  ('50000000-0000-4000-8000-000000000004', 'role', '30000000-0000-4000-8000-000000000005', NULL, 1::bigint << 32, 0),
  ('50000000-0000-4000-8000-000000000004', 'role', '30000000-0000-4000-8000-000000000003', NULL, 4, 0),
  ('50000000-0000-4000-8000-000000000004', 'role', '30000000-0000-4000-8000-000000000007', NULL, 0, 0),
  ('50000000-0000-4000-8000-000000000005', 'role', '30000000-0000-4000-8000-000000000013', NULL, 4, 0),
  ('50000000-0000-4000-8000-000000000005', 'role', '30000000-0000-4000-8000-000000000014', NULL, 1::bigint << 32, 0);

INSERT INTO public.messages (id, channel_id, thread_id, user_id, content, is_system, metadata, created_at) VALUES
  ('60000000-0000-4000-8000-000000000001', '50000000-0000-4000-8000-000000000001', NULL, '10000000-0000-4000-8000-000000000002',
   '[{"type":"text","text":"parent"}]', false, '{}', now() - interval '50 minutes'),
  ('60000000-0000-4000-8000-000000000002', '50000000-0000-4000-8000-000000000002', NULL, NULL,
   '[{"type":"text","text":"started a thread"}]', true,
   '{"type":"thread_created","thread_id":"70000000-0000-4000-8000-000000000002"}', now() - interval '40 minutes'),
  ('60000000-0000-4000-8000-000000000003', '50000000-0000-4000-8000-000000000002', NULL, '10000000-0000-4000-8000-000000000001',
   '[{"type":"text","text":"locked parent"}]', false, '{}', now() - interval '30 minutes');

INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by, archived, archived_at,
                            auto_archive_duration, locked, federation_status, created_at, updated_at) VALUES
  ('70000000-0000-4000-8000-000000000001', '50000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000001',
   'open thread', '10000000-0000-4000-8000-000000000002', false, NULL, NULL, false, 'pending', now() - interval '50 minutes', now()),
  ('70000000-0000-4000-8000-000000000002', '50000000-0000-4000-8000-000000000002', '60000000-0000-4000-8000-000000000002',
   'closed thread', '10000000-0000-4000-8000-000000000001', true, now() - interval '10 minutes', 60, false, 'pending', now() - interval '40 minutes', now()),
  ('70000000-0000-4000-8000-000000000003', '50000000-0000-4000-8000-000000000002', '60000000-0000-4000-8000-000000000003',
   'locked thread', '10000000-0000-4000-8000-000000000001', false, NULL, 10080, true, 'pending', now() - interval '30 minutes', now());

INSERT INTO public.messages (id, channel_id, thread_id, user_id, content, created_at) VALUES
  ('60000000-0000-4000-8000-000000000011', '50000000-0000-4000-8000-000000000001', '70000000-0000-4000-8000-000000000001',
   '10000000-0000-4000-8000-000000000002', '[{"type":"text","text":"first reply"}]', now() - interval '45 minutes'),
  ('60000000-0000-4000-8000-000000000012', '50000000-0000-4000-8000-000000000001', '70000000-0000-4000-8000-000000000001',
   '10000000-0000-4000-8000-000000000001', '[{"type":"text","text":"second reply"}]', now() - interval '44 minutes'),
  ('60000000-0000-4000-8000-000000000013', '50000000-0000-4000-8000-000000000002', '70000000-0000-4000-8000-000000000002',
   '10000000-0000-4000-8000-000000000001', '[{"type":"text","text":"closed reply"}]', now() - interval '39 minutes');

UPDATE public.threads SET message_count = 2, member_count = 2, last_message_id = '60000000-0000-4000-8000-000000000012',
       last_message_at = now() - interval '44 minutes'
 WHERE id = '70000000-0000-4000-8000-000000000001';
UPDATE public.threads SET message_count = 1, member_count = 1, last_message_id = '60000000-0000-4000-8000-000000000013',
       last_message_at = now() - interval '39 minutes'
 WHERE id = '70000000-0000-4000-8000-000000000002';

INSERT INTO public.thread_members (thread_id, user_id) VALUES
  ('70000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001'),
  ('70000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002'),
  ('70000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001');

INSERT INTO public.user_presence (profile_id, status, online, is_mobile, last_seen_at, published_status, published_mobile) VALUES
  ('10000000-0000-4000-8000-000000000001', 2, true, false, now(), 2, false),
  ('10000000-0000-4000-8000-000000000002', 1, true, true, now(), 1, false),
  ('10000000-0000-4000-8000-000000000003', 3, false, false, now() - interval '1 hour', 0, false);
INSERT INTO public.presence_devices (profile_id, device_id, is_mobile, last_seen_at) VALUES
  ('10000000-0000-4000-8000-000000000001', 'desk-1', false, now()),
  ('10000000-0000-4000-8000-000000000002', 'phone-1', true, now());

-- Creates the activity index reads: a ChatThread, a Note, and objects given as a string and an array.
INSERT INTO public.ap_activities (id, ap_id, ap_type, actor_ap_id, object_type, activity_data, status, is_local, created_at, origin_domain) VALUES
  ('80000000-0000-4000-8000-000000000001', 'https://remote.example/activities/1', 'Create', 'https://remote.example/users/r', 'ChatThread',
   '{"type":"Create","object":{"id":"https://remote.example/threads/1","type":"ChatThread"}}', 'completed', false, now(), 'remote.example'),
  ('80000000-0000-4000-8000-000000000002', 'https://remote.example/activities/2', 'Create', 'https://remote.example/users/r', 'Note',
   '{"type":"Create","object":{"id":"https://remote.example/notes/2","type":"Note"}}', 'completed', false, now(), 'remote.example'),
  ('80000000-0000-4000-8000-000000000003', 'https://remote.example/activities/3', 'Create', 'https://remote.example/users/r', NULL,
   '{"type":"Create","object":"https://remote.example/notes/3"}', 'completed', false, now(), 'remote.example'),
  ('80000000-0000-4000-8000-000000000004', 'https://remote.example/activities/4', 'Create', 'https://remote.example/users/r', NULL,
   '{"type":"Create","object":["https://remote.example/notes/4"]}', 'completed', false, now(), 'remote.example');

INSERT INTO public.admin_instance_stats (id, computed_at, compute_ms, users_total, users_local, users_federated,
    users_suspended, users_new_24h, servers_total, servers_active_30d, posts_total, posts_24h, instances_total,
    instances_blocked, instances_trusted, instances_active_7d, instances_new_24h, queue_pending, queue_delivered,
    queue_failed, endpoints_total, endpoints_dead, endpoints_healthy, endpoints_failing, endpoints_failures,
    endpoints_successes, db_size_bytes)
VALUES (true, now(), 10, 3, 2, 1, 0, 3, 2, 1, 6, 6, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)
ON CONFLICT (id) DO NOTHING;

SET session_replication_role = origin;

-- Category templates through the release's own RPC, as the server's owner: a mask of bit 32 alone
-- is one no client of that release builds, and the RPC stores it.
SELECT set_config('request.jwt.claim.sub', 'a0000000-0000-4000-8000-000000000001', false),
       set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', false);
SET ROLE authenticated;
SELECT public.set_category_permissions('40000000-0000-4000-8000-000000000001', '[
  {"target_type":"role","role_id":"30000000-0000-4000-8000-000000000003","allow_permissions":"20","deny_permissions":"0"},
  {"target_type":"role","role_id":"30000000-0000-4000-8000-000000000005","allow_permissions":"4294967296","deny_permissions":"0"}]');
SELECT public.set_category_permissions('40000000-0000-4000-8000-000000000002', '[
  {"target_type":"role","role_id":"30000000-0000-4000-8000-000000000004","allow_permissions":"0","deny_permissions":"4294967296"},
  {"target_type":"role","role_id":"30000000-0000-4000-8000-000000000001","allow_permissions":"0","deny_permissions":"4"},
  {"target_type":"user","user_id":"10000000-0000-4000-8000-000000000002","allow_permissions":"4294969344","deny_permissions":"0"}]');
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', false), set_config('request.jwt.claims', '', false);

-- What the release stored: the templates, and the channels that follow them.
DO $$
BEGIN
    IF (SELECT count(*) FROM public.channel_category_permission_overrides) <> 5 THEN
        RAISE EXCEPTION 'seed: set_category_permissions stored % template rows, not 5',
            (SELECT count(*) FROM public.channel_category_permission_overrides);
    END IF;
    IF (SELECT count(*) FROM public.channel_permission_overrides
         WHERE channel_id IN ('50000000-0000-4000-8000-000000000001', '50000000-0000-4000-8000-000000000002',
                              '50000000-0000-4000-8000-000000000003')) <> 7 THEN
        RAISE EXCEPTION 'seed: the synced channels hold % rows, not 7',
            (SELECT count(*) FROM public.channel_permission_overrides
              WHERE channel_id IN ('50000000-0000-4000-8000-000000000001', '50000000-0000-4000-8000-000000000002',
                                   '50000000-0000-4000-8000-000000000003'));
    END IF;
END;
$$;
