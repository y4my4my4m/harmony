-- admin_instance_stats after 20261204100003_admin_stats_local_signups.sql: users_local_new_24h
-- counts local profiles created in the 24 h before computed_at; users_new_24h still counts every
-- profile created then.
--
--   e427...1  local, created now
--   e427...2  local, suspended, created now
--   e427...3  local, created 2 days ago
--   e427...4  remote, created now
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(6);

CREATE FUNCTION pg_temp.snap(p_name text) RETURNS jsonb LANGUAGE sql AS
  $$ SELECT current_setting('tests.snap_' || p_name)::jsonb $$;
-- Stores admin_instance_stats(true) as alice under p_name, from a snapshot old enough to recompute.
CREATE FUNCTION pg_temp.refresh_as_admin(p_name text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE public.admin_instance_stats SET computed_at = computed_at - interval '61 seconds' WHERE id;
  PERFORM tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
  PERFORM set_config('tests.snap_' || p_name, public.admin_instance_stats(true)::text, true);
  PERFORM tests.clear_authentication();
END $$;

UPDATE public.profiles SET is_admin = true WHERE id = '11111111-0000-0000-0000-000000000001';

SELECT is((SELECT is_nullable || ' ' || data_type || ' ' || coalesce(column_default, 'no default')
             FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'admin_instance_stats' AND column_name = 'users_local_new_24h'),
          'NO bigint no default',
          'users_local_new_24h is a bigint, never null, with no default');

DELETE FROM public.admin_instance_stats;
SELECT pg_temp.refresh_as_admin('a');
SELECT is((pg_temp.snap('a') ->> 'users_local_new_24h')::bigint,
          (SELECT count(*) FROM public.profiles
            WHERE is_local AND created_at >= (pg_temp.snap('a') ->> 'computed_at')::timestamptz - interval '24 hours'),
          'users_local_new_24h counts local profiles of the last 24 h');

INSERT INTO public.profiles (id, username, display_name, is_local, domain, federated_id, created_at) VALUES
  ('e4270000-0000-0000-0000-000000000001', 'local427a', 'La', true, 'localhost', NULL, now()),
  ('e4270000-0000-0000-0000-000000000002', 'local427b', 'Lb', true, 'localhost', NULL, now()),
  ('e4270000-0000-0000-0000-000000000003', 'local427c', 'Lc', true, 'localhost', NULL, now() - interval '2 days'),
  ('e4270000-0000-0000-0000-000000000004', 'remote427', 'R', false, 'r427.test', 'https://r427.test/u/r', now());
UPDATE public.profiles SET is_suspended = true, suspension_reason = '427' WHERE id = 'e4270000-0000-0000-0000-000000000002';

SELECT pg_temp.refresh_as_admin('b');
SELECT is((pg_temp.snap('b') ->> 'users_local_new_24h')::bigint - (pg_temp.snap('a') ->> 'users_local_new_24h')::bigint, 2::bigint,
          'two local profiles of the last 24 h, a suspended one included; not the two-day-old or the remote one');
SELECT is((pg_temp.snap('b') ->> 'users_new_24h')::bigint - (pg_temp.snap('a') ->> 'users_new_24h')::bigint, 3::bigint,
          'users_new_24h still counts every profile of the last 24 h');

-- A snapshot stored before this column gets the figure for its own window.
SELECT is((SELECT count(*) FROM public.profiles p, public.admin_instance_stats s
            WHERE s.id AND p.created_at >= s.computed_at - interval '24 hours' AND p.created_at < s.computed_at AND p.is_local),
          (pg_temp.snap('b') ->> 'users_local_new_24h')::bigint,
          'the migration''s backfill predicate matches the refresh');

-- Estimates -----------------------------------------------------------------------------------
ANALYZE public.profiles;
SELECT public.refresh_admin_instance_stats(0);
SELECT ok((SELECT NOT ('users_local_new_24h' = ANY (approximate))
                  AND users_local_new_24h = (pg_temp.snap('b') ->> 'users_local_new_24h')::bigint
             FROM public.admin_instance_stats),
          'users_local_new_24h stays exact when totals are estimated');

SELECT * FROM finish();
ROLLBACK;
