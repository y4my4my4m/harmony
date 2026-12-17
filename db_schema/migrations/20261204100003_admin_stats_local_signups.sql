-- admin_instance_stats: local signups in the last 24 hours.
--
-- users_local_new_24h counts profiles with is_local true created in the 24 h before computed_at:
-- accounts that signed up here. users_new_24h, every profile created in that window, is unchanged;
-- on a federating instance it is mostly remote accounts federation discovered.
--
-- Cost. One range of idx_profiles_created_at (20261124600001) counts both: the window's rows are
-- read from the heap for is_local, a day of profiles at most.
--
-- The stored snapshot gets the figure for its own window.

BEGIN;

SET LOCAL lock_timeout = '3s';

ALTER TABLE public.admin_instance_stats ADD COLUMN IF NOT EXISTS users_local_new_24h bigint NOT NULL DEFAULT 0;
UPDATE public.admin_instance_stats s
   SET users_local_new_24h = (SELECT count(*) FROM public.profiles p
                               WHERE p.created_at >= s.computed_at - interval '24 hours'
                                 AND p.created_at < s.computed_at
                                 AND p.is_local)
 WHERE s.id;
ALTER TABLE public.admin_instance_stats ALTER COLUMN users_local_new_24h DROP DEFAULT;
COMMENT ON COLUMN public.admin_instance_stats.users_local_new_24h IS
    'Profiles with is_local true created in the 24 h before computed_at: local signups.';

CREATE OR REPLACE FUNCTION public.refresh_admin_instance_stats(p_exact_limit bigint DEFAULT 2000000)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
    v_at     timestamptz := clock_timestamp();
    v_day    timestamptz := v_at - interval '24 hours';
    v_week   timestamptz := v_at - interval '7 days';
    v_month  timestamptz := v_at - interval '30 days';
    v_limit  bigint := COALESCE(p_exact_limit, 2000000);
    v_est_profiles boolean;
    v_est_servers  boolean;
    v_est_posts    boolean;
    v_est_queue    boolean;
    s public.admin_instance_stats%ROWTYPE;
BEGIN
    IF NOT pg_try_advisory_xact_lock(hashtextextended('admin_instance_stats', 0)) THEN
        RETURN false;
    END IF;

    SELECT bool_or(c.oid = 'public.profiles'::regclass AND c.reltuples > v_limit),
           bool_or(c.oid = 'public.servers'::regclass AND c.reltuples > v_limit),
           bool_or(c.oid = 'public.posts'::regclass AND c.reltuples > v_limit),
           bool_or(c.oid = 'public.federation_delivery_queue'::regclass AND c.reltuples > v_limit)
      INTO v_est_profiles, v_est_servers, v_est_posts, v_est_queue
      FROM pg_class c
     WHERE c.oid IN ('public.profiles'::regclass, 'public.servers'::regclass, 'public.posts'::regclass,
                     'public.federation_delivery_queue'::regclass);

    s.id := true;
    s.computed_at := v_at;

    IF v_est_profiles THEN
        s.users_total := harmony_private.stat_count('public.profiles', 'true', true);
        s.users_local := harmony_private.stat_count('public.profiles', 't.is_local', true);
    ELSE
        SELECT count(*), count(*) FILTER (WHERE p.is_local)
          INTO s.users_total, s.users_local
          FROM public.profiles p;
    END IF;
    s.users_federated := GREATEST(s.users_total - s.users_local, 0);
    s.users_suspended := harmony_private.stat_count('public.profiles', 't.is_suspended', v_est_profiles);
    SELECT count(*), count(*) FILTER (WHERE p.is_local)
      INTO s.users_new_24h, s.users_local_new_24h
      FROM public.profiles p
     WHERE p.created_at >= v_day;

    s.servers_total := harmony_private.stat_count('public.servers', 'true', v_est_servers);
    SELECT count(*) INTO s.servers_active_30d
      FROM public.servers sv
     WHERE EXISTS (
            SELECT 1
              FROM public.channels c
             WHERE c.server_id = sv.id
               AND (EXISTS (SELECT 1
                              FROM public.messages m
                             WHERE m.channel_id = c.id
                               AND m.thread_id IS NULL
                               AND (m.is_deleted IS NULL OR m.is_deleted = false)
                               AND m.created_at >= v_month)
                    OR EXISTS (SELECT 1
                                 FROM public.threads th
                                 JOIN public.messages m ON m.thread_id = th.id
                                WHERE th.channel_id = c.id
                                  AND m.created_at >= v_month
                                  AND m.is_deleted IS NOT TRUE)));

    s.posts_total := harmony_private.stat_count('public.posts', 't.is_deleted = false', v_est_posts);
    SELECT count(*) INTO s.posts_24h FROM public.posts p WHERE p.is_deleted = false AND p.created_at >= v_day;

    SELECT count(*),
           count(*) FILTER (WHERE fi.is_blocked),
           count(*) FILTER (WHERE fi.is_trusted),
           count(*) FILTER (WHERE fi.last_seen_at >= v_week),
           count(*) FILTER (WHERE fi.created_at >= v_day)
      INTO s.instances_total, s.instances_blocked, s.instances_trusted, s.instances_active_7d, s.instances_new_24h
      FROM public.federated_instances fi;

    s.queue_pending := harmony_private.stat_count('public.federation_delivery_queue', $w$t.status = 'pending'$w$, v_est_queue);
    s.queue_delivered := harmony_private.stat_count('public.federation_delivery_queue', $w$t.status = 'delivered'$w$, v_est_queue);
    s.queue_failed := harmony_private.stat_count('public.federation_delivery_queue', $w$t.status = 'failed'$w$, v_est_queue);

    SELECT count(*),
           count(*) FILTER (WHERE e.is_dead),
           count(*) FILTER (WHERE e.is_dead IS NOT TRUE AND e.consecutive_failures = 0),
           count(*) FILTER (WHERE e.consecutive_failures > 0),
           COALESCE(sum(e.total_failures), 0),
           COALESCE(sum(e.total_successes), 0)
      INTO s.endpoints_total, s.endpoints_dead, s.endpoints_healthy, s.endpoints_failing,
           s.endpoints_failures, s.endpoints_successes
      FROM public.federation_endpoint_health e;

    s.db_size_bytes := pg_database_size(current_database());

    s.approximate := array_remove(ARRAY[
        CASE WHEN v_est_profiles THEN 'users_total' END,
        CASE WHEN v_est_profiles THEN 'users_local' END,
        CASE WHEN v_est_profiles THEN 'users_federated' END,
        CASE WHEN v_est_profiles THEN 'users_suspended' END,
        CASE WHEN v_est_servers THEN 'servers_total' END,
        CASE WHEN v_est_posts THEN 'posts_total' END,
        CASE WHEN v_est_queue THEN 'queue_pending' END,
        CASE WHEN v_est_queue THEN 'queue_delivered' END,
        CASE WHEN v_est_queue THEN 'queue_failed' END
    ], NULL);
    s.compute_ms := ceil(extract(epoch FROM clock_timestamp() - v_at) * 1000);

    -- WHERE id: PostgREST sessions load safeupdate, which refuses a DELETE without a WHERE.
    DELETE FROM public.admin_instance_stats WHERE id;
    INSERT INTO public.admin_instance_stats VALUES (s.*);
    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_admin_instance_stats(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_admin_instance_stats(bigint) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
