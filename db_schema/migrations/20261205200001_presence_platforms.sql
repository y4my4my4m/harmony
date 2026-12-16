-- Presence as Discord combines it across a user's sessions.
--
--   presence_devices.platform  desktop | web | mobile, as the client reports it
--   presence_devices.idle      that device's user has been away from it
--   presence_devices.status    the status that device sent in its last heartbeat; NULL: none
--   presence_device_statuses   the status a three-argument client's device sent last, kept
--                              after its presence_devices row goes
--   user_presence.status       the status the user chose, one for the account: 1 online, 2 away,
--                              3 busy, 4 invisible
--
-- A device is live 150 s after its last heartbeat, 390 s while idle: an idle client whose last
-- input is 15 minutes old beats every 300 s (userDataService), and 390 s covers that and 90 s of
-- timer delay in a hidden page. The same window holds in presence_state, presence_publish,
-- presence_sweep and @here (handle_role_mention_notifications, 20261216100004).
--
-- Published status: 0 with no live device or chosen invisible; chosen online reads away when
-- every live device is idle; any other choice reads as chosen. Published phone: published
-- online, every live device that is not idle is a phone, and profiles.presence_show_mobile.
-- Discord's client draws the phone for the same case (client_status.mobile online, desktop
-- and web not), never beside away or busy.
--
-- The chosen status changes through presence_set_status. presence_heartbeat answers it, and
-- takes a choice only from a client that sends the status it holds on every beat (p_status): a
-- status that differs from the one the same device sent before. A repeated status chooses
-- nothing, nor does a device's first beat. An account's first beat starts it with the status it
-- carries.
--
-- presence_heartbeat keeps its three-argument call: p_is_mobile without p_platform is mobile or
-- web. Such a client (1.9.9) shows the status it sends and reads none back, and resumes with that
-- status after its device row goes (no longer live, presence_offline): the status it sent before is
-- read from presence_device_statuses, so a resumed beat with it chooses nothing and a changed one
-- is a choice. A device with no status kept (a new tab, a row from before this migration) chooses
-- nothing on its first beat. It sends no p_idle and reports an idle device as status 2: after
-- online, or on the device's first beat, 2 marks the device idle and chooses nothing. Cost on its
-- beat: one primary-key read of presence_device_statuses; a write on a device's first status and
-- on each change. Measured with pgbench, 3,000 beats a run (supabase/postgres 15.8.1.060): 1.7 to
-- 1.9 ms a beat with the read, 1.8 to 2.0 ms without it.
--
-- Two transactions, profiles first. Each waits for one table's ACCESS EXCLUSIVE lock holding
-- none on the other: presence_heartbeat locks profiles before presence_devices and
-- presence_sweep presence_devices before profiles, so both ALTERs in one transaction deadlock
-- with one of them in either order. presence_device_statuses references profiles alone and is
-- created in the first; its policy has a transaction of its own between the two.

BEGIN;

SET LOCAL lock_timeout = '3s';

ALTER TABLE public.profiles
    ADD COLUMN IF NOT EXISTS presence_show_mobile boolean NOT NULL DEFAULT true;
COMMENT ON COLUMN public.profiles.presence_show_mobile IS
  'Others see a phone in place of the status dot while this user is online from phones only.';

CREATE OR REPLACE FUNCTION public.presence_show_mobile_changed()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    PERFORM public.presence_publish(NEW.id);
    RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER presence_show_mobile_changed
    AFTER UPDATE OF presence_show_mobile ON public.profiles
    FOR EACH ROW
    WHEN (OLD.presence_show_mobile IS DISTINCT FROM NEW.presence_show_mobile)
    EXECUTE FUNCTION public.presence_show_mobile_changed();

-- At most 20 devices per profile, as presence_devices: the least recently changed gives way.
CREATE TABLE IF NOT EXISTS public.presence_device_statuses (
    profile_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    device_id  text NOT NULL,
    status     smallint NOT NULL,
    changed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (profile_id, device_id),
    CONSTRAINT presence_device_statuses_status_check CHECK (status BETWEEN 1 AND 4),
    CONSTRAINT presence_device_statuses_device_id_length CHECK (char_length(device_id) BETWEEN 1 AND 64)
);
COMMENT ON TABLE public.presence_device_statuses IS
'The status each three-argument (1.9.9) client device sent last; outlives its presence_devices row.';

ALTER TABLE public.presence_device_statuses ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.presence_device_statuses FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.presence_device_statuses TO service_role;

COMMIT;

-- The policy, in a transaction of its own, created when absent: a policy statement locks
-- supautils' auth, realtime and storage tables to COMMIT (20261203100001).
BEGIN;

SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.presence_device_statuses'::regclass
                                              AND polname = 'presence_device_statuses_service_role') THEN
        CREATE POLICY presence_device_statuses_service_role ON public.presence_device_statuses
            TO service_role USING (true) WITH CHECK (true);
    END IF;
END;
$$;

COMMIT;

BEGIN;

SET LOCAL lock_timeout = '3s';

-- Whether this transaction adds presence_devices.platform: the stored statuses below convert then
-- and on no later run.
DO $$
BEGIN
    PERFORM set_config('harmony.presence_status_reset',
                       (NOT EXISTS (SELECT 1 FROM information_schema.columns
                                     WHERE table_schema = 'public' AND table_name = 'presence_devices'
                                       AND column_name = 'platform'))::text, true);
END;
$$;

ALTER TABLE public.presence_devices
    ADD COLUMN IF NOT EXISTS platform text NOT NULL DEFAULT 'web',
    ADD COLUMN IF NOT EXISTS idle boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS status smallint;
ALTER TABLE public.presence_devices DROP CONSTRAINT IF EXISTS presence_devices_platform_check;
ALTER TABLE public.presence_devices ADD CONSTRAINT presence_devices_platform_check
    CHECK (platform IN ('desktop', 'web', 'mobile'));
UPDATE public.presence_devices SET platform = 'mobile' WHERE is_mobile AND platform <> 'mobile';

-- A status 2 stored before this migration is an idle device's report or a chosen away, one
-- number for both. Idle is per device from here; every stored 2 becomes online. A 2 stored after
-- is a chosen away.
UPDATE public.user_presence SET status = 1
 WHERE status = 2 AND current_setting('harmony.presence_status_reset', true) = 'true';

-- Presence as others see it, from live devices and the chosen status. self_mobile is the phone
-- rule without presence_show_mobile: the user's own view. presence_publish and presence_sweep
-- compute the same state in their own reads.
CREATE OR REPLACE FUNCTION public.presence_state(
    p_profile_id uuid,
    OUT online boolean,
    OUT status smallint,
    OUT mobile boolean,
    OUT self_mobile boolean,
    OUT seen timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT d.live,
           CASE WHEN NOT d.live OR up.status = 4 THEN 0::smallint
                WHEN up.status = 1 AND d.all_idle THEN 2::smallint
                ELSE up.status END,
           d.live AND up.status = 1 AND NOT d.all_idle AND d.active_mobile
                  AND COALESCE(p.presence_show_mobile, true),
           d.live AND NOT d.all_idle AND d.active_mobile,
           d.seen
      FROM public.user_presence up
      LEFT JOIN public.profiles p ON p.id = up.profile_id
     CROSS JOIN LATERAL (
            SELECT count(*) > 0 AS live,
                   COALESCE(bool_and(x.idle), false) AS all_idle,
                   COALESCE(bool_and(x.platform = 'mobile') FILTER (WHERE NOT x.idle), false) AS active_mobile,
                   max(x.last_seen_at) AS seen
              FROM public.presence_devices x
             WHERE x.profile_id = up.profile_id
               AND x.last_seen_at > now() - CASE WHEN x.idle THEN interval '390 seconds'
                                                 ELSE interval '150 seconds' END) d
     WHERE up.profile_id = p_profile_id;
$$;

-- 20261113100001 with presence_state's state computed in its own query: a presence_state call,
-- a SQL function planned on every call, cost each heartbeat 0.2 to 0.4 ms (pgbench, 2,500
-- accounts live, supabase/postgres 15.8.1.060). The row is locked by a statement of its own: a
-- statement that waits for the lock reads the devices of the snapshot it took before the wait.
CREATE OR REPLACE FUNCTION public.presence_publish(p_profile_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_state   record;
    v_publish boolean;
    v_payload jsonb;
    v_target  uuid;
BEGIN
    PERFORM 1 FROM public.user_presence WHERE profile_id = p_profile_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN;
    END IF;

    SELECT up.published_status, up.published_mobile, up.published_at,
           d.live AS online,
           CASE WHEN NOT d.live OR up.status = 4 THEN 0::smallint
                WHEN up.status = 1 AND d.all_idle THEN 2::smallint
                ELSE up.status END AS status,
           d.live AND up.status = 1 AND NOT d.all_idle AND d.active_mobile
                  AND COALESCE(p.presence_show_mobile, true) AS mobile,
           d.live AND NOT d.all_idle AND d.active_mobile AS self_mobile,
           d.seen
      INTO v_state
      FROM public.user_presence up
      LEFT JOIN public.profiles p ON p.id = up.profile_id
     CROSS JOIN LATERAL (
            SELECT count(*) > 0 AS live,
                   COALESCE(bool_and(x.idle), false) AS all_idle,
                   COALESCE(bool_and(x.platform = 'mobile') FILTER (WHERE NOT x.idle), false) AS active_mobile,
                   max(x.last_seen_at) AS seen
              FROM public.presence_devices x
             WHERE x.profile_id = up.profile_id
               AND x.last_seen_at > now() - CASE WHEN x.idle THEN interval '390 seconds'
                                                 ELSE interval '150 seconds' END) d
     WHERE up.profile_id = p_profile_id;

    v_publish := (v_state.status <> v_state.published_status OR v_state.mobile <> v_state.published_mobile)
                 AND NOT COALESCE(v_state.published_at > now() - interval '1 second', false);

    UPDATE public.user_presence
       SET online = v_state.online,
           is_mobile = v_state.self_mobile,
           last_seen_at = COALESCE(v_state.seen, last_seen_at),
           published_status = CASE WHEN v_publish THEN v_state.status ELSE published_status END,
           published_mobile = CASE WHEN v_publish THEN v_state.mobile ELSE published_mobile END,
           published_at = CASE WHEN v_publish THEN now() ELSE published_at END
     WHERE profile_id = p_profile_id;

    IF NOT v_publish THEN
        RETURN;
    END IF;

    v_payload := jsonb_build_object(
        'type', 'presence:update',
        'user_id', p_profile_id,
        'online', v_state.status <> 0,
        'status', v_state.status,
        'is_mobile', v_state.mobile);

    FOR v_target IN
        SELECT us.server_id FROM public.user_servers us
         WHERE us.user_id = p_profile_id AND us.status = 'accepted'
           AND NOT public.server_is_large(us.server_id)
    LOOP
        PERFORM realtime.send(v_payload, 'presence_event', 'server-presence:' || v_target::text, true);
    END LOOP;

    FOR v_target IN
        SELECT DISTINCT other.user_id
          FROM public.conversation_participants mine
          JOIN public.conversation_participants other ON other.conversation_id = mine.conversation_id
          JOIN public.profiles p ON p.id = other.user_id
         WHERE mine.user_id = p_profile_id AND mine.left_at IS NULL
           AND other.left_at IS NULL AND other.user_id <> p_profile_id
           AND p.is_local IS TRUE
           AND NOT EXISTS (SELECT 1 FROM public.user_blocks bl
                            WHERE bl.blocker_id = p_profile_id AND bl.blocked_user_id = other.user_id
                              AND (bl.expires_at IS NULL OR bl.expires_at > now()))
    LOOP
        PERFORM realtime.send(v_payload, 'user_event', 'user:' || v_target::text, true);
    END LOOP;
END;
$$;

-- Sets the status p_profile_id chose. A change reaches the account's own devices as
-- presence:update on its user channel: the state others read, and the choice as `chosen`.
CREATE OR REPLACE FUNCTION public.presence_choose(p_profile_id uuid, p_status smallint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_state record;
BEGIN
    INSERT INTO public.user_presence AS up (profile_id, status)
    VALUES (p_profile_id, p_status)
    ON CONFLICT (profile_id) DO UPDATE SET status = EXCLUDED.status
     WHERE up.status <> EXCLUDED.status;
    IF NOT FOUND THEN
        RETURN;
    END IF;

    SELECT * INTO v_state FROM public.presence_state(p_profile_id);
    PERFORM realtime.send(
        jsonb_build_object(
            'type', 'presence:update',
            'user_id', p_profile_id,
            'online', v_state.status <> 0,
            'status', v_state.status,
            'is_mobile', v_state.mobile,
            'chosen', p_status),
        'user_event', 'user:' || p_profile_id::text, true);
END;
$$;

-- The caller's status, for every device of the account.
CREATE OR REPLACE FUNCTION public.presence_set_status(p_status smallint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_me uuid := public.get_current_profile_id();
BEGIN
    IF v_me IS NULL THEN
        RAISE EXCEPTION 'presence_set_status: no profile for the caller' USING ERRCODE = '42501';
    END IF;
    IF p_status IS NULL OR p_status NOT BETWEEN 1 AND 4 THEN
        RAISE EXCEPTION 'presence_set_status: invalid status' USING ERRCODE = '22023';
    END IF;

    PERFORM public.presence_choose(v_me, p_status);
    PERFORM public.presence_publish(v_me);
END;
$$;

-- Returns the chosen status. p_status NULL: the client chooses through presence_set_status.
DROP FUNCTION IF EXISTS public.presence_heartbeat(text, smallint, boolean);
DROP FUNCTION IF EXISTS public.presence_heartbeat(text, smallint, boolean, text, boolean);
CREATE OR REPLACE FUNCTION public.presence_heartbeat(
    p_device_id text,
    p_status smallint DEFAULT NULL,
    p_is_mobile boolean DEFAULT false,
    p_platform text DEFAULT NULL,
    p_idle boolean DEFAULT false)
RETURNS smallint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_me       uuid := public.get_current_profile_id();
    v_platform text := COALESCE(p_platform, CASE WHEN p_is_mobile THEN 'mobile' ELSE 'web' END);
    v_idle     boolean := COALESCE(p_idle, false);
    v_prev     smallint;
    v_known    boolean;
    v_kept     smallint;
    v_sent     smallint := p_status;
    v_chosen   smallint;
BEGIN
    IF v_me IS NULL THEN
        RAISE EXCEPTION 'presence_heartbeat: no profile for the caller' USING ERRCODE = '42501';
    END IF;
    IF p_device_id IS NULL OR char_length(p_device_id) NOT BETWEEN 1 AND 64
       OR p_status NOT BETWEEN 1 AND 4
       OR v_platform NOT IN ('desktop', 'web', 'mobile') THEN
        RAISE EXCEPTION 'presence_heartbeat: invalid device, status or platform' USING ERRCODE = '22023';
    END IF;

    SELECT d.status INTO v_prev
      FROM public.presence_devices d
     WHERE d.profile_id = v_me AND d.device_id = p_device_id;
    v_known := FOUND;
    IF p_platform IS NULL THEN
        SELECT s.status INTO v_kept
          FROM public.presence_device_statuses s
         WHERE s.profile_id = v_me AND s.device_id = p_device_id;
        v_prev := COALESCE(v_kept, v_prev);
    END IF;

    -- A three-argument client's idle device: away after online, or on its first beat.
    IF p_platform IS NULL AND p_status = 2 AND COALESCE(v_prev, 1) = 1 THEN
        v_idle := true;
        v_sent := v_prev;
    END IF;

    -- At most 20 devices per profile: a new one takes the place of the oldest.
    IF NOT v_known THEN
        DELETE FROM public.presence_devices
         WHERE profile_id = v_me
           AND device_id IN (SELECT d.device_id FROM public.presence_devices d
                              WHERE d.profile_id = v_me
                              ORDER BY d.last_seen_at DESC
                              OFFSET 19);
    END IF;

    INSERT INTO public.presence_devices (profile_id, device_id, is_mobile, platform, idle, status, last_seen_at)
    VALUES (v_me, p_device_id, v_platform = 'mobile', v_platform, v_idle, v_sent, now())
    ON CONFLICT (profile_id, device_id)
    DO UPDATE SET is_mobile = EXCLUDED.is_mobile, platform = EXCLUDED.platform,
                  idle = EXCLUDED.idle, status = EXCLUDED.status, last_seen_at = EXCLUDED.last_seen_at;

    IF v_sent <> v_prev THEN
        PERFORM public.presence_choose(v_me, v_sent);
    ELSE
        INSERT INTO public.user_presence (profile_id, status)
        VALUES (v_me, COALESCE(v_sent, 1))
        ON CONFLICT (profile_id) DO NOTHING;
    END IF;

    IF p_platform IS NULL AND v_sent IS NOT NULL AND v_sent IS DISTINCT FROM v_kept THEN
        INSERT INTO public.presence_device_statuses (profile_id, device_id, status, changed_at)
        VALUES (v_me, p_device_id, v_sent, now())
        ON CONFLICT (profile_id, device_id)
        DO UPDATE SET status = EXCLUDED.status, changed_at = EXCLUDED.changed_at;
        IF v_kept IS NULL THEN
            DELETE FROM public.presence_device_statuses
             WHERE profile_id = v_me
               AND device_id <> p_device_id
               AND device_id IN (SELECT s.device_id FROM public.presence_device_statuses s
                                  WHERE s.profile_id = v_me AND s.device_id <> p_device_id
                                  ORDER BY s.changed_at DESC
                                  OFFSET 19);
        END IF;
    END IF;

    PERFORM public.presence_publish(v_me);

    SELECT up.status INTO v_chosen FROM public.user_presence up WHERE up.profile_id = v_me;
    RETURN v_chosen;
END;
$$;

-- Drops dead devices and publishes every profile whose published state is stale, idle and
-- phone changes held back by the once-a-second limit included. The state is presence_state's,
-- read for every row at once. Measured at 100,000 user_presence rows, 2,000 to 10,000 of them
-- online (supabase/postgres 15.8.1.060): a presence_state call per row 1 s a sweep, this read
-- 12 ms.
CREATE OR REPLACE FUNCTION public.presence_sweep()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_profile uuid;
    v_count   integer := 0;
BEGIN
    DELETE FROM public.presence_devices
     WHERE last_seen_at <= now() - interval '150 seconds'
       AND (NOT idle OR last_seen_at <= now() - interval '390 seconds');
    FOR v_profile IN
        WITH d AS (
            SELECT x.profile_id,
                   bool_and(x.idle) AS all_idle,
                   COALESCE(bool_and(x.platform = 'mobile') FILTER (WHERE NOT x.idle), false) AS active_mobile
              FROM public.presence_devices x
             WHERE x.last_seen_at > now() - CASE WHEN x.idle THEN interval '390 seconds'
                                                 ELSE interval '150 seconds' END
             GROUP BY x.profile_id)
        SELECT up.profile_id
          FROM public.user_presence up
          LEFT JOIN d ON d.profile_id = up.profile_id
         WHERE up.online <> (d.profile_id IS NOT NULL)
            OR up.published_status <> CASE WHEN d.profile_id IS NULL OR up.status = 4 THEN 0
                                           WHEN up.status = 1 AND d.all_idle THEN 2
                                           ELSE up.status END
            OR up.published_mobile <> (d.profile_id IS NOT NULL AND up.status = 1 AND NOT d.all_idle
                                       AND d.active_mobile
                                       AND COALESCE((SELECT p.presence_show_mobile FROM public.profiles p
                                                      WHERE p.id = up.profile_id), true))
    LOOP
        PERFORM public.presence_publish(v_profile);
        v_count := v_count + 1;
    END LOOP;
    RETURN v_count;
END;
$$;

DO $$
DECLARE
    fn regprocedure;
    grantee text;
BEGIN
    FOR fn IN
        SELECT p.oid::regprocedure FROM pg_proc p
         WHERE p.pronamespace = 'public'::regnamespace
           AND p.proname IN ('presence_heartbeat', 'presence_set_status')
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', fn);
    END LOOP;

    FOR fn IN
        SELECT p.oid::regprocedure FROM pg_proc p
         WHERE p.pronamespace = 'public'::regnamespace
           AND p.proname IN ('presence_state', 'presence_publish', 'presence_choose', 'presence_sweep',
                             'presence_show_mobile_changed')
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn);
        FOREACH grantee IN ARRAY ARRAY['postgres', 'supabase_admin', 'service_role'] LOOP
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = grantee) THEN
                EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', fn, grantee);
            END IF;
        END LOOP;
    END LOOP;
END;
$$;

COMMIT;
