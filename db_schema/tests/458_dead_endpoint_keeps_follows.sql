-- 20261220200001_dead_endpoint_keeps_follows.sql: a dead endpoint keeps its follows and inboxes;
-- federation_domain_answered revives a domain's endpoints except those refused with 404 or 410.
--
--   lo458      local account
--   ro458      remote account on down458.test, following and followed by lo458

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(12);

INSERT INTO auth.users (id, instance_id, aud, role, email) VALUES
  ('f4580000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'lo458@test.local');
INSERT INTO public.profiles (id, auth_user_id, username, display_name, is_local) VALUES
  ('f4580000-0000-0000-0000-0000000000c1', 'f4580000-0000-0000-0000-0000000000a1', 'lo458', 'Local', true);
INSERT INTO public.profiles (id, username, display_name, is_local, domain, federated_id, inbox_url, shared_inbox_url) VALUES
  ('f4580000-0000-0000-0000-0000000000d1', 'ro458', 'Remote', false, 'down458.test',
   'https://down458.test/users/ro458', 'https://down458.test/users/ro458/inbox', 'https://down458.test/inbox');
INSERT INTO public.follows (follower_id, following_id, status) VALUES
  ('f4580000-0000-0000-0000-0000000000c1', 'f4580000-0000-0000-0000-0000000000d1', 'accepted'),
  ('f4580000-0000-0000-0000-0000000000d1', 'f4580000-0000-0000-0000-0000000000c1', 'accepted');

SELECT hasnt_trigger('public', 'federation_endpoint_health', 'federation_endpoint_health_cleanup_trigger',
  'marking an endpoint dead runs no cleanup');
SELECT hasnt_function('public', 'cleanup_dead_endpoint_users', ARRAY['text'], 'cleanup_dead_endpoint_users is gone');

-- Failing for 7 days: dead, follows and inboxes kept ---------------------------------------
SELECT public.update_endpoint_health('https://down458.test/inbox', 'down458.test', false, 521, 'HTTP 521');
UPDATE public.federation_endpoint_health SET first_failure_at = now() - interval '7 days 1 minute'
 WHERE endpoint_url = 'https://down458.test/inbox';
SELECT public.update_endpoint_health('https://down458.test/inbox', 'down458.test', false, 521, 'HTTP 521');
SELECT is((SELECT is_dead FROM public.federation_endpoint_health WHERE endpoint_url = 'https://down458.test/inbox'),
  true, 'failing for 7 days: dead');
SELECT is((SELECT count(*)::int FROM public.follows
            WHERE 'f4580000-0000-0000-0000-0000000000d1' IN (follower_id, following_id)),
  2, 'a dead endpoint keeps both follows');
SELECT is((SELECT row(inbox_url, shared_inbox_url)::text FROM public.profiles WHERE id = 'f4580000-0000-0000-0000-0000000000d1'),
  row('https://down458.test/users/ro458/inbox', 'https://down458.test/inbox')::text,
  'a dead endpoint keeps the remote profile''s inboxes');

-- A gone personal inbox and a healthy endpoint on the same domain ---------------------------
SELECT public.update_endpoint_health('https://down458.test/users/gone/inbox', 'down458.test', false, 410, 'HTTP 410');
UPDATE public.federation_endpoint_health SET first_failure_at = now() - interval '25 hours'
 WHERE endpoint_url = 'https://down458.test/users/gone/inbox';
SELECT public.update_endpoint_health('https://down458.test/users/gone/inbox', 'down458.test', false, 410, 'HTTP 410');
SELECT public.update_endpoint_health('https://down458.test/users/fine/inbox', 'down458.test', true, 202, NULL);

-- The domain answers ---------------------------------------------------------------------
SELECT is(public.federation_domain_answered('DOWN458.test'), 1, 'one endpoint revived');
SELECT is((SELECT row(is_dead, first_failure_at IS NULL, consecutive_failures)::text
             FROM public.federation_endpoint_health WHERE endpoint_url = 'https://down458.test/inbox'),
  row(false, true, 0)::text, 'the shared inbox is no longer dead or failing');
SELECT is((SELECT is_dead FROM public.federation_endpoint_health WHERE endpoint_url = 'https://down458.test/users/gone/inbox'),
  true, 'an inbox refused with 410 stays dead');
SELECT is((SELECT total_failures FROM public.federation_endpoint_health WHERE endpoint_url = 'https://down458.test/inbox'),
  2, 'totals are kept');
SELECT is(public.federation_domain_answered('down458.test'), 0, 'answering again changes nothing');
SELECT is(public.federation_domain_answered('elsewhere458.test'), 0, 'an unknown domain changes nothing');

SELECT ok(NOT has_function_privilege('authenticated', 'public.federation_domain_answered(text)', 'EXECUTE')
      AND NOT has_function_privilege('anon', 'public.federation_domain_answered(text)', 'EXECUTE'),
  'federation_domain_answered is not callable by clients');

SELECT * FROM finish();
ROLLBACK;
