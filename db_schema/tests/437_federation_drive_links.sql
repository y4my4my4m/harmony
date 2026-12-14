-- Drive links over federation (20261213100001_federation_drive_links.sql):
-- federation_drive_link_files and the Drive branch of federation_media_access.
--
--   alice    owns server_1 and every file below
--   carol    remote member of server_1 on remote437.example
--   staff437 a channel of server_1 @everyone does not view
--   Copy437  a server held as a copy, hosted by host437.example
--
-- Files (alice's Drive, message_media u/...):
--   channel.png  shared with #general          server.png   shared with server_1
--   public.png   anyone with the link          private.png  no share
--   expired.png  shared with #general, expired trashed.png  shared with #general, in the trash
--   staff.png    shared with staff437          copy.png     shared with Copy437
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(26);

UPDATE public.servers SET federation_enabled = true WHERE id = '55555555-0000-0000-0000-000000000005';

INSERT INTO storage.buckets (id, name, public)
VALUES ('message_media', 'message_media', false)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.profiles (id, username, display_name, is_local, domain, federated_id, inbox_url)
VALUES ('f4370000-0000-0000-0000-000000000001', 'carol437', 'Carol', false, 'remote437.example',
        'https://remote437.example/users/carol437', 'https://remote437.example/users/carol437/inbox');
INSERT INTO public.user_servers (user_id, server_id, status)
VALUES ('f4370000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'accepted');

INSERT INTO public.channels (id, server_id, name, type) VALUES
  ('f4370000-0000-0000-0000-000000000002', '55555555-0000-0000-0000-000000000005', 'staff437', 0);
-- @everyone loses VIEW_CHANNEL (bit 1) on staff437.
INSERT INTO public.channel_permission_overrides (channel_id, target_type, role_id, user_id, allow_permissions, deny_permissions)
SELECT 'f4370000-0000-0000-0000-000000000002', 'role', r.id, NULL, 0, 2
  FROM public.server_roles r
 WHERE r.server_id = '55555555-0000-0000-0000-000000000005' AND r.is_default;

INSERT INTO public.servers (id, name, owner, is_local_server, federation_inbox_url, ap_id)
VALUES ('f4370000-0000-0000-0000-000000000003', 'Copy437', '11111111-0000-0000-0000-000000000001', false,
        'https://host437.example/servers/abc/inbox', 'https://host437.example/servers/abc');

CREATE FUNCTION tests.f437(p_name text) RETURNS public.drive_files
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $fn$
  SELECT * FROM public.drive_files WHERE path = 'u/aaaaaaaa-0000-0000-0000-000000000001/' || p_name
$fn$;
CREATE FUNCTION tests.files437(p_channel uuid, p_conversation uuid, p_tokens text[], p_ids uuid[] DEFAULT NULL)
RETURNS text LANGUAGE sql STABLE AS $fn$
  SELECT COALESCE(string_agg(split_part(r.path, '/', 3), ',' ORDER BY split_part(r.path, '/', 3)), '')
    FROM public.federation_drive_link_files(p_channel, p_conversation, p_tokens, p_ids) r
$fn$;

INSERT INTO storage.objects (bucket_id, name, metadata, user_metadata)
SELECT 'message_media', 'u/aaaaaaaa-0000-0000-0000-000000000001/' || n,
       '{"size": 70, "mimetype": "image/png"}', jsonb_build_object('name', n)
  FROM unnest(ARRAY['channel.png', 'server.png', 'public.png', 'private.png', 'expired.png',
                    'trashed.png', 'staff.png', 'copy.png']) n;
UPDATE public.drive_files f
   SET link_token = 'tok437-' || replace(split_part(f.path, '/', 3), '.png', '') || '-0123456789'
 WHERE f.path LIKE 'u/aaaaaaaa-0000-0000-0000-000000000001/%.png';

INSERT INTO public.drive_shares (file_id, scope, target_id, expires_at) VALUES
  ((tests.f437('channel.png')).id, 'channel', '66666666-0000-0000-0000-000000000006', NULL),
  ((tests.f437('server.png')).id, 'server', '55555555-0000-0000-0000-000000000005', NULL),
  ((tests.f437('expired.png')).id, 'channel', '66666666-0000-0000-0000-000000000006', now() - interval '1 minute'),
  ((tests.f437('trashed.png')).id, 'channel', '66666666-0000-0000-0000-000000000006', NULL),
  ((tests.f437('staff.png')).id, 'channel', 'f4370000-0000-0000-0000-000000000002', NULL),
  ((tests.f437('copy.png')).id, 'server', 'f4370000-0000-0000-0000-000000000003', NULL);
INSERT INTO public.drive_shares (file_id, scope, token)
VALUES ((tests.f437('public.png')).id, 'link', (tests.f437('public.png')).link_token);
UPDATE public.drive_files SET state = 'trashed', trashed_at = now() WHERE id = (tests.f437('trashed.png')).id;

-- federation_drive_link_files ------------------------------------------------------------

SELECT is(
    tests.files437('66666666-0000-0000-0000-000000000006', NULL,
                   (SELECT array_agg(link_token) FROM public.drive_files WHERE link_token LIKE 'tok437-%')),
    'channel.png,public.png,server.png',
    '#general carries the files shared with it or its server, and the public one; not one unshared, expired or trashed');
SELECT is(
    tests.files437('f4370000-0000-0000-0000-000000000002', NULL,
                   ARRAY[(tests.f437('staff.png')).link_token, (tests.f437('channel.png')).link_token]),
    'staff.png', 'another channel carries what is shared with it, not #general''s share');
SELECT is(
    tests.files437(NULL, 'f4370000-0000-0000-0000-0000000000c1',
                   ARRAY[(tests.f437('channel.png')).link_token, (tests.f437('public.png')).link_token]),
    'public.png', 'a conversation carries public files only');
SELECT is(
    tests.files437('66666666-0000-0000-0000-000000000006', NULL, NULL, ARRAY[(tests.f437('channel.png')).id]),
    'channel.png', 'a 1.8.11 /drive/file/ link names the file by id');
SELECT is(tests.files437(NULL, NULL, ARRAY[(tests.f437('public.png')).link_token]), '', 'no room, no file');
SELECT is(tests.files437('66666666-0000-0000-0000-000000000006', NULL, ARRAY['tok437-missing-0123456789']), '',
          'an unknown token, no file');

-- federation_media_access ----------------------------------------------------------------

SELECT ok(public.federation_media_access((tests.f437('channel.png')).path, 'remote437.example'),
          'a file shared with #general loads for an instance that receives #general');
SELECT ok(NOT public.federation_media_access((tests.f437('channel.png')).path, 'stranger437.example'),
          'not for an instance that does not');
SELECT ok(public.federation_media_access((tests.f437('server.png')).path, 'remote437.example'),
          'a file shared with the server loads for an instance with an accepted member');
SELECT ok(NOT public.federation_media_access((tests.f437('server.png')).path, 'stranger437.example'),
          'not for an instance without one');
SELECT ok(NOT public.federation_media_access((tests.f437('server.png')).path, '*'),
          'a server share never loads for any reader of public channels');
SELECT ok(public.federation_media_access((tests.f437('public.png')).path, 'stranger437.example'),
          'a public file loads for any instance');
SELECT ok(NOT public.federation_media_access((tests.f437('private.png')).path, 'remote437.example'),
          'an unshared file loads for none');
SELECT ok(NOT public.federation_media_access((tests.f437('expired.png')).path, 'remote437.example'),
          'nor an expired share');
SELECT ok(NOT public.federation_media_access((tests.f437('trashed.png')).path, 'remote437.example'),
          'nor a file in the trash');
SELECT ok(NOT public.federation_media_access((tests.f437('staff.png')).path, 'remote437.example'),
          'a share with a channel the instance''s member cannot view loads for none there');
SELECT ok(public.federation_media_access((tests.f437('copy.png')).path, 'host437.example'),
          'a file shared with a server held as a copy loads for its host');
SELECT ok(NOT public.federation_media_access((tests.f437('copy.png')).path, 'remote437.example'),
          'and for no other instance');

-- The share is read on each request.
DELETE FROM public.drive_shares WHERE file_id = (tests.f437('channel.png')).id;
SELECT ok(NOT public.federation_media_access((tests.f437('channel.png')).path, 'remote437.example'),
          'unshared, the file stops loading');
UPDATE public.drive_shares SET expires_at = now() - interval '1 second'
 WHERE file_id = (tests.f437('server.png')).id;
SELECT ok(NOT public.federation_media_access((tests.f437('server.png')).path, 'remote437.example'),
          'expired, the same');
UPDATE public.servers SET federation_enabled = false WHERE id = '55555555-0000-0000-0000-000000000005';
UPDATE public.drive_shares SET expires_at = NULL WHERE file_id = (tests.f437('server.png')).id;
SELECT ok(NOT public.federation_media_access((tests.f437('server.png')).path, 'remote437.example'),
          'with federation off for the server, a server share loads for none');
UPDATE public.servers SET federation_enabled = true WHERE id = '55555555-0000-0000-0000-000000000005';
UPDATE public.instance_config SET config_value = 'false' WHERE config_key = 'drive_enabled';
SELECT ok(NOT public.federation_media_access((tests.f437('public.png')).path, 'stranger437.example'),
          'with Drive off, a public file loads for none');
SELECT is(tests.files437('66666666-0000-0000-0000-000000000006', NULL, ARRAY[(tests.f437('public.png')).link_token]), '',
          'and no message carries it');
UPDATE public.instance_config SET config_value = 'true' WHERE config_key = 'drive_enabled';

-- Callers -------------------------------------------------------------------------------

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT throws_ok($q$SELECT * FROM public.federation_drive_link_files('66666666-0000-0000-0000-000000000006', NULL, NULL, NULL)$q$,
                 '42501', NULL, 'a signed-in caller is refused');
SELECT tests.clear_authentication();
SELECT ok(NOT has_function_privilege('authenticated', 'public.federation_drive_link_files(uuid, uuid, text[], uuid[], uuid)', 'EXECUTE')
          AND NOT has_function_privilege('anon', 'public.federation_drive_link_files(uuid, uuid, text[], uuid[], uuid)', 'EXECUTE')
          AND has_function_privilege('service_role', 'public.federation_drive_link_files(uuid, uuid, text[], uuid[], uuid)', 'EXECUTE'),
          'only the service role executes federation_drive_link_files');
SELECT ok(NOT has_function_privilege('authenticated', 'public.federation_media_access(text, text)', 'EXECUTE'),
          'and federation_media_access stays the service role''s');

SELECT * FROM finish();
ROLLBACK;
