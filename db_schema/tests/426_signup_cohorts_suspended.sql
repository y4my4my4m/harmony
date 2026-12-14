-- get_signup_cohorts after 20261204100002_signup_cohorts_suspended.sql: suspended accounts count
-- in signups and suspended, in the current-state columns a 1.9.9 client divides by signups
-- (441_signup_cohorts_client_versions.sql), and in no other column.
--
-- Cohort M is the UTC month five months back; its accounts sign up on day 3 of M, so every
-- window has ended. t0 is that signup time. Fixture accounts move to 2001.
--
--   s1  S1 member; C1 at t0+1h (answered by s2 at +30m); webpush; follows s2
--   s2  suspended; S1 member; C1 at t0+1h30m; webpush; follows s1
--   s3  suspended; nothing
--   s4  is_suspended NULL; nothing
--   s5  remote, suspended: not counted
--
-- Expected for M: signups 4, suspended 2, joined 2, joined another's 2, day 1 1/2, days 1-7 1/2,
-- answered within 1 h 1/1, push 2, follows 2. With s3 unsuspended: suspended 1, day 1 1/3.

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(8);

UPDATE auth.users SET created_at = '2001-01-01 00:00:00+00' WHERE email LIKE '%@test.local';
UPDATE public.profiles SET is_admin = true WHERE id = '11111111-0000-0000-0000-000000000001';

CREATE TEMP TABLE ctx ON COMMIT DROP AS
SELECT (date_trunc('month', (now() AT TIME ZONE 'UTC') - interval '5 months') + interval '2 days')
           AT TIME ZONE 'UTC' AS t0;
GRANT SELECT ON ctx TO PUBLIC;

INSERT INTO auth.users (id, instance_id, aud, role, email, created_at)
SELECT ('42600000-0000-0000-0000-0000000000a' || n)::uuid, '00000000-0000-0000-0000-000000000000',
       'authenticated', 'authenticated', 's' || n || '@cohort426.local', ctx.t0 + n * interval '1 minute'
  FROM ctx, generate_series(1, 5) n;

INSERT INTO public.profiles (id, auth_user_id, username, display_name, is_local, domain, is_suspended, created_at)
SELECT ('42600000-0000-0000-0000-0000000000b' || n)::uuid, ('42600000-0000-0000-0000-0000000000a' || n)::uuid,
       'cohort426_s' || n, 'S' || n, n <> 5, CASE WHEN n = 5 THEN 'remote426.example' ELSE 'localhost' END,
       CASE WHEN n IN (2, 3, 5) THEN true WHEN n = 4 THEN NULL ELSE false END, ctx.t0
  FROM ctx, generate_series(1, 5) n;

INSERT INTO public.user_servers (user_id, server_id, status) VALUES
  ('42600000-0000-0000-0000-0000000000b1', '55555555-0000-0000-0000-000000000005', 'accepted'),
  ('42600000-0000-0000-0000-0000000000b2', '55555555-0000-0000-0000-000000000005', 'accepted')
ON CONFLICT (user_id, server_id) DO UPDATE SET status = EXCLUDED.status;

INSERT INTO public.channels (id, server_id, name, type)
VALUES ('42600000-0000-0000-0000-0000000000d1', '55555555-0000-0000-0000-000000000005', 'cohort-426', 0);

INSERT INTO public.messages (channel_id, user_id, content, created_at)
SELECT '42600000-0000-0000-0000-0000000000d1', v.uid::uuid, '[{"type":"text","text":"x"}]', ctx.t0 + v.off
  FROM ctx, (VALUES
    ('42600000-0000-0000-0000-0000000000b1', interval '1 hour'),
    ('42600000-0000-0000-0000-0000000000b2', interval '90 minutes')
  ) AS v(uid, off);

INSERT INTO public.push_subscriptions (user_id, endpoint, p256dh, auth, transport) VALUES
  ('42600000-0000-0000-0000-0000000000b1', 'https://push.example/s1', 'k', 'a', 'webpush'),
  ('42600000-0000-0000-0000-0000000000b2', 'https://push.example/s2', 'k', 'a', 'webpush');

INSERT INTO public.follows (follower_id, following_id, status) VALUES
  ('42600000-0000-0000-0000-0000000000b1', '42600000-0000-0000-0000-0000000000b2', 'accepted'),
  ('42600000-0000-0000-0000-0000000000b2', '42600000-0000-0000-0000-0000000000b1', 'accepted');

-- Surface --------------------------------------------------------------------------------
SELECT is((SELECT proargnames[3:5] FROM pg_proc WHERE oid = 'public.get_signup_cohorts(integer, text)'::regprocedure),
          ARRAY['cohort_start', 'signups', 'suspended'],
          'suspended follows signups');
SELECT ok(NOT has_function_privilege('anon', 'public.get_signup_cohorts(integer, text)', 'EXECUTE')
          AND NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                           WHERE p.oid = 'public.get_signup_cohorts(integer, text)'::regprocedure
                             AND a.grantee = 0)
          AND has_function_privilege('authenticated', 'public.get_signup_cohorts(integer, text)', 'EXECUTE')
          AND has_function_privilege('service_role', 'public.get_signup_cohorts(integer, text)', 'EXECUTE'),
          'authenticated and service_role execute it; anon and PUBLIC do not');
SELECT ok((SELECT prosecdef AND proconfig @> ARRAY['search_path=public, pg_temp']
             FROM pg_proc WHERE oid = 'public.get_signup_cohorts(integer, text)'::regprocedure),
          'SECURITY DEFINER with a pinned search_path');

-- Counts ---------------------------------------------------------------------------------
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
CREATE TEMP TABLE monthly ON COMMIT DROP AS SELECT * FROM public.get_signup_cohorts(6, 'month');

SELECT results_eq(
    $q$SELECT signups, suspended, joined_server, joined_other_server,
              day1_eligible, wrote_day1, days1_7_eligible, active_days1_7,
              first_message_eligible, answered_1h, answered_24h, has_push, follows_anyone
         FROM monthly
        WHERE cohort_start = (SELECT (t0 AT TIME ZONE 'UTC')::date - 2 FROM ctx)$q$,
    $q$VALUES (4, 2, 2, 2, 2, 1, 2, 1, 1, 1, 1, 2, 2)$q$,
    'signups, suspended and the current-state columns count every local account; the windows count the two not suspended');
SELECT is((SELECT count(*)::integer FROM monthly WHERE signups = 0 AND suspended <> 0), 0,
          'a month without signups has no suspended accounts');
SELECT is((SELECT sum(suspended)::integer FROM monthly), 2, 'a suspended remote account is not counted');

SELECT tests.clear_authentication();
UPDATE public.profiles SET is_suspended = false WHERE id = '42600000-0000-0000-0000-0000000000b3';
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');

SELECT results_eq(
    $q$SELECT signups, suspended, day1_eligible, wrote_day1
         FROM public.get_signup_cohorts(6, 'month')
        WHERE cohort_start = (SELECT (t0 AT TIME ZONE 'UTC')::date - 2 FROM ctx)$q$,
    $q$VALUES (4, 1, 3, 1)$q$,
    'suspension is current state: an unsuspended account counts in the rates again');

-- Service role ---------------------------------------------------------------------------
SELECT tests.clear_authentication();
-- service_role has no USAGE on the tests schema; the result is asserted after RESET ROLE.
CREATE TEMP TABLE as_service (n integer) ON COMMIT DROP;
GRANT ALL ON as_service TO PUBLIC;
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);
SET LOCAL ROLE service_role;
INSERT INTO as_service SELECT sum(suspended)::integer FROM public.get_signup_cohorts(6, 'month');
RESET ROLE;
SELECT set_config('request.jwt.claims', '', true);
SELECT is((SELECT n FROM as_service), 1, 'the service role reads suspended');

SELECT * FROM finish();
ROLLBACK;
