-- get_signup_cohorts after 20261204100002_signup_cohorts_suspended.sql, read by both clients.
--
-- A 1.9.9 client divides joined_server, joined_other_server, has_push and follows_anyone by
-- signups: those columns count every account of the cohort, suspended ones included, as
-- 20261006200001 did. A 1.9.10 client divides their *_not_suspended twins by signups - suspended.
-- The writing windows count accounts not suspended on both sides of their rate.
--
-- Cohort M is the UTC month five months back; its accounts sign up on day 3 of M. Fixture accounts
-- move to 2001.
--
--   s1  S5 member; C1 at t0+1h; webpush; follows s2
--   s2  suspended; S5 member; C1 at t0+90m; webpush; follows s1
--   s3  suspended; S5 member
--   s4  nothing
--
-- Expected for M: signups 4, suspended 2; joined 3 of 4, not suspended 1 of 2; joined another's
-- server likewise; push 2 of 4, 1 of 2; follows 2 of 4, 1 of 2; day 1 1 of 2.

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(6);

UPDATE auth.users SET created_at = '2001-01-01 00:00:00+00' WHERE email LIKE '%@test.local';
UPDATE public.profiles SET is_admin = true WHERE id = '11111111-0000-0000-0000-000000000001';

CREATE TEMP TABLE ctx ON COMMIT DROP AS
SELECT (date_trunc('month', (now() AT TIME ZONE 'UTC') - interval '5 months') + interval '2 days')
           AT TIME ZONE 'UTC' AS t0;
GRANT SELECT ON ctx TO PUBLIC;

INSERT INTO auth.users (id, instance_id, aud, role, email, created_at)
SELECT ('44100000-0000-0000-0000-0000000000a' || n)::uuid, '00000000-0000-0000-0000-000000000000',
       'authenticated', 'authenticated', 's' || n || '@cohort441.local', ctx.t0 + n * interval '1 minute'
  FROM ctx, generate_series(1, 4) n;

INSERT INTO public.profiles (id, auth_user_id, username, display_name, is_local, domain, is_suspended, created_at)
SELECT ('44100000-0000-0000-0000-0000000000b' || n)::uuid, ('44100000-0000-0000-0000-0000000000a' || n)::uuid,
       'cohort441_s' || n, 'S' || n, true, 'localhost', n IN (2, 3), ctx.t0
  FROM ctx, generate_series(1, 4) n;

INSERT INTO public.user_servers (user_id, server_id, status)
SELECT ('44100000-0000-0000-0000-0000000000b' || n)::uuid, '55555555-0000-0000-0000-000000000005', 'accepted'
  FROM generate_series(1, 3) n
ON CONFLICT (user_id, server_id) DO UPDATE SET status = EXCLUDED.status;

INSERT INTO public.channels (id, server_id, name, type)
VALUES ('44100000-0000-0000-0000-0000000000d1', '55555555-0000-0000-0000-000000000005', 'cohort-441', 0);

INSERT INTO public.messages (channel_id, user_id, content, created_at)
SELECT '44100000-0000-0000-0000-0000000000d1', v.uid::uuid, '[{"type":"text","text":"x"}]', ctx.t0 + v.off
  FROM ctx, (VALUES
    ('44100000-0000-0000-0000-0000000000b1', interval '1 hour'),
    ('44100000-0000-0000-0000-0000000000b2', interval '90 minutes')
  ) AS v(uid, off);

INSERT INTO public.push_subscriptions (user_id, endpoint, p256dh, auth, transport) VALUES
  ('44100000-0000-0000-0000-0000000000b1', 'https://push.example/c441-1', 'k', 'a', 'webpush'),
  ('44100000-0000-0000-0000-0000000000b2', 'https://push.example/c441-2', 'k', 'a', 'webpush');

INSERT INTO public.follows (follower_id, following_id, status) VALUES
  ('44100000-0000-0000-0000-0000000000b1', '44100000-0000-0000-0000-0000000000b2', 'accepted'),
  ('44100000-0000-0000-0000-0000000000b2', '44100000-0000-0000-0000-0000000000b1', 'accepted');

-- Surface --------------------------------------------------------------------------------
SELECT is((SELECT proargnames[20:24] FROM pg_proc WHERE oid = 'public.get_signup_cohorts(integer, text)'::regprocedure),
          ARRAY['follows_anyone', 'joined_server_not_suspended', 'joined_other_server_not_suspended',
                'has_push_not_suspended', 'follows_anyone_not_suspended'],
          'the counts without suspended accounts follow follows_anyone');

-- Counts ---------------------------------------------------------------------------------
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
CREATE TEMP TABLE monthly ON COMMIT DROP AS SELECT * FROM public.get_signup_cohorts(6, 'month');
CREATE TEMP TABLE m ON COMMIT DROP AS
SELECT * FROM monthly WHERE cohort_start = (SELECT (t0 AT TIME ZONE 'UTC')::date - 2 FROM ctx);

SELECT results_eq(
    $q$SELECT signups, suspended, joined_server, joined_other_server, has_push, follows_anyone FROM m$q$,
    $q$VALUES (4, 2, 3, 3, 2, 2)$q$,
    'the current-state columns count every account, as a 1.9.9 client divides them by signups');
SELECT results_eq(
    $q$SELECT joined_server_not_suspended, joined_other_server_not_suspended,
              has_push_not_suspended, follows_anyone_not_suspended FROM m$q$,
    $q$VALUES (1, 1, 1, 1)$q$,
    'their twins count the accounts not suspended');
SELECT results_eq(
    $q$SELECT day1_eligible, wrote_day1, days1_7_eligible, active_days1_7, first_message_eligible FROM m$q$,
    $q$VALUES (2, 1, 2, 1, 1)$q$,
    'the writing windows count accounts not suspended on both sides of their rate');
SELECT is((SELECT count(*)::integer FROM monthly
            WHERE joined_server_not_suspended > joined_server
               OR has_push_not_suspended > has_push
               OR follows_anyone_not_suspended > follows_anyone
               OR joined_other_server_not_suspended > joined_other_server),
          0, 'no twin exceeds the count of every account');

SELECT tests.clear_authentication();
UPDATE public.profiles SET is_suspended = false WHERE id = '44100000-0000-0000-0000-0000000000b3';
SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');

SELECT results_eq(
    $q$SELECT suspended, joined_server, joined_server_not_suspended
         FROM public.get_signup_cohorts(6, 'month')
        WHERE cohort_start = (SELECT (t0 AT TIME ZONE 'UTC')::date - 2 FROM ctx)$q$,
    $q$VALUES (1, 3, 2)$q$,
    'an unsuspended account counts in the twins again; the count of every account stays');

SELECT * FROM finish();
ROLLBACK;
