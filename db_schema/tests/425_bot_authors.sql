-- get_bot_authors after 20261204100001_bot_authors.sql: bots as message authors, many at once.
--
-- Fixture server_1: alice owns it, bob is a member, mallory is not, banned holds a banned row.
-- Added here:
--   owner425   owns every bot below; not a member of server_1
--   admin425   instance admin, member of nothing
--   pending425 pending row on server_1
--   alpha425   public bot, installed in no server
--   bravo425   private bot, installed in server_1
--   charlie425 private bot, installation in server_1 inactive
--   delta425   private bot, inactive, installation in server_1 active
--   echo425    private bot, installed nowhere

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(16);

INSERT INTO auth.users (id, instance_id, aud, role, email) VALUES
  ('f4250000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'owner425@test.local'),
  ('f4250000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'admin425@test.local'),
  ('f4250000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pending425@test.local');
INSERT INTO public.profiles (id, auth_user_id, username, display_name, is_local, is_admin) VALUES
  ('f4251000-0000-0000-0000-000000000001', 'f4250000-0000-0000-0000-000000000001', 'owner425', 'Owner 425', true, false),
  ('f4251000-0000-0000-0000-000000000002', 'f4250000-0000-0000-0000-000000000002', 'admin425', 'Admin 425', true, true),
  ('f4251000-0000-0000-0000-000000000003', 'f4250000-0000-0000-0000-000000000003', 'pending425', 'Pending 425', true, false);
INSERT INTO public.user_servers (user_id, server_id, status)
VALUES ('f4251000-0000-0000-0000-000000000003', '55555555-0000-0000-0000-000000000005', 'pending');

INSERT INTO public.bots (id, username, display_name, avatar_url, owner_id, is_public, is_active) VALUES
  ('f4252000-0000-0000-0000-00000000000a', 'alpha425',   'Alpha :fire:', 'https://cdn.test/alpha.png', 'f4251000-0000-0000-0000-000000000001', true,  true),
  ('f4252000-0000-0000-0000-00000000000b', 'bravo425',   NULL,           NULL,                         'f4251000-0000-0000-0000-000000000001', false, true),
  ('f4252000-0000-0000-0000-00000000000c', 'charlie425', 'Charlie',      NULL,                         'f4251000-0000-0000-0000-000000000001', false, true),
  ('f4252000-0000-0000-0000-00000000000d', 'delta425',   'Delta',        NULL,                         'f4251000-0000-0000-0000-000000000001', false, false),
  ('f4252000-0000-0000-0000-00000000000e', 'echo425',    'Echo',         NULL,                         'f4251000-0000-0000-0000-000000000001', false, true);
INSERT INTO public.bot_server_permissions (bot_id, server_id, installed_by, is_active) VALUES
  ('f4252000-0000-0000-0000-00000000000b', '55555555-0000-0000-0000-000000000005', '11111111-0000-0000-0000-000000000001', true),
  ('f4252000-0000-0000-0000-00000000000c', '55555555-0000-0000-0000-000000000005', '11111111-0000-0000-0000-000000000001', false),
  ('f4252000-0000-0000-0000-00000000000d', '55555555-0000-0000-0000-000000000005', '11111111-0000-0000-0000-000000000001', true);

-- Usernames of the bots in the fixture the caller sees, in order; NULL auth is a session with no profile.
CREATE FUNCTION pg_temp.authors425(p_auth uuid, p_ids uuid[] DEFAULT ARRAY[
    'f4252000-0000-0000-0000-00000000000a', 'f4252000-0000-0000-0000-00000000000b',
    'f4252000-0000-0000-0000-00000000000c', 'f4252000-0000-0000-0000-00000000000d',
    'f4252000-0000-0000-0000-00000000000e', '00000000-0000-0000-0000-0000000000ff']::uuid[])
RETURNS text[] LANGUAGE plpgsql AS $fn$
DECLARE
    v text[];
BEGIN
    IF p_auth IS NULL THEN
        PERFORM tests.clear_authentication();
    ELSE
        PERFORM tests.authenticate_as(p_auth);
    END IF;
    SELECT coalesce(array_agg(a.username ORDER BY a.username), '{}') INTO v FROM public.get_bot_authors(p_ids) a;
    PERFORM tests.clear_authentication();
    RETURN v;
END;
$fn$;

-- Surface ---------------------------------------------------------------------------------
SELECT ok((SELECT p.prosecdef AND p.proconfig @> ARRAY['search_path=public, pg_temp'] AND p.provolatile = 's'
             FROM pg_proc p WHERE p.oid = 'public.get_bot_authors(uuid[])'::regprocedure),
          'get_bot_authors is STABLE SECURITY DEFINER with a pinned search_path');
SELECT is((SELECT pg_get_userbyid(p.proowner) FROM pg_proc p WHERE p.oid = 'public.get_bot_authors(uuid[])'::regprocedure),
          (SELECT pg_get_userbyid(p.proowner) FROM pg_proc p WHERE p.oid = 'public.get_bot_profile(uuid)'::regprocedure),
          'get_bot_authors has get_bot_profile''s owner');
SELECT ok(NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                       WHERE p.oid = 'public.get_bot_authors(uuid[])'::regprocedure AND a.grantee = 0)
          AND has_function_privilege('anon', 'public.get_bot_authors(uuid[])', 'EXECUTE')
          AND has_function_privilege('authenticated', 'public.get_bot_authors(uuid[])', 'EXECUTE')
          AND has_function_privilege('service_role', 'public.get_bot_authors(uuid[])', 'EXECUTE'),
          'anon, authenticated and service_role execute get_bot_authors; PUBLIC does not');

-- Visibility ------------------------------------------------------------------------------
SELECT is(pg_temp.authors425('bbbbbbbb-0000-0000-0000-000000000002'),
          ARRAY['alpha425', 'bravo425', 'charlie425', 'delta425'],
          'a member sees public bots and every bot ever installed in the server, inactive ones included');
SELECT is(pg_temp.authors425('cccccccc-0000-0000-0000-000000000003'), ARRAY['alpha425'],
          'a non-member sees public bots only');
SELECT is(pg_temp.authors425('dddddddd-0000-0000-0000-000000000004'), ARRAY['alpha425'],
          'a banned member sees public bots only');
SELECT is(pg_temp.authors425('f4250000-0000-0000-0000-000000000003'), ARRAY['alpha425'],
          'a pending member sees public bots only');
SELECT is(pg_temp.authors425('f4250000-0000-0000-0000-000000000001'),
          ARRAY['alpha425', 'bravo425', 'charlie425', 'delta425', 'echo425'],
          'an owner sees every bot they own');
SELECT is(pg_temp.authors425('f4250000-0000-0000-0000-000000000002'),
          ARRAY['alpha425', 'bravo425', 'charlie425', 'delta425', 'echo425'],
          'an instance admin sees every bot');
SELECT is(pg_temp.authors425(NULL), ARRAY['alpha425'], 'a session with no profile sees public bots only');

SELECT tests.authenticate_as_anon();
SELECT is((SELECT array_agg(a.username) FROM public.get_bot_authors(ARRAY['f4252000-0000-0000-0000-00000000000a',
                                                                        'f4252000-0000-0000-0000-00000000000b']::uuid[]) a),
          ARRAY['alpha425'], 'anon sees public bots only');
SELECT tests.clear_authentication();

-- Shape -----------------------------------------------------------------------------------
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT results_eq(
    $q$SELECT id, username, display_name, avatar_url FROM public.get_bot_authors(
         ARRAY['f4252000-0000-0000-0000-00000000000a', 'f4252000-0000-0000-0000-00000000000b']::uuid[]) ORDER BY username$q$,
    $q$VALUES ('f4252000-0000-0000-0000-00000000000a'::uuid, 'alpha425'::text, 'Alpha :fire:'::text, 'https://cdn.test/alpha.png'::text),
              ('f4252000-0000-0000-0000-00000000000b'::uuid, 'bravo425'::text, NULL::text, NULL::text)$q$,
    'a row is the bot''s id, username, display name and avatar as stored');
SELECT is_empty($q$SELECT 1 FROM public.get_bot_authors('{}'::uuid[])$q$, 'no ids, no rows');
SELECT is_empty($q$SELECT 1 FROM public.get_bot_authors(NULL)$q$, 'NULL ids, no rows');
SELECT is((SELECT count(*)::int FROM public.get_bot_authors(
             array_fill('f4252000-0000-0000-0000-00000000000a'::uuid, ARRAY[3]))), 1,
          'a repeated id returns one row');
SELECT is((SELECT count(*)::int FROM public.get_bot_authors(
             array_fill('00000000-0000-0000-0000-0000000000ff'::uuid, ARRAY[100])
             || ARRAY['f4252000-0000-0000-0000-00000000000a']::uuid[])), 0,
          'ids past the first 100 are not read');
SELECT tests.clear_authentication();

SELECT * FROM finish();
ROLLBACK;
