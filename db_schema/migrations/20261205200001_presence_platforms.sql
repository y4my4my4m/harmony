-- Presence as Discord combines it across a user's sessions.
--
--   presence_devices.platform  desktop | web | mobile, as the client reports it
--   presence_devices.idle      that device's user has been away from it
--   user_presence.status       the status the user chose: 1 online, 2 away, 3 busy, 4 invisible
--
-- Published status: 0 with no live device or chosen invisible; chosen online reads away when
-- every live device is idle; any other choice reads as chosen. Published phone: published
-- online, every live device that is not idle is a phone, and profiles.presence_show_mobile.
-- Discord's client draws the phone for the same case (client_status.mobile online, desktop
-- and web not), never beside away or busy.
--
-- presence_heartbeat keeps its three-argument call: p_is_mobile without p_platform is mobile or
-- web, and a client that sends no p_idle is never idle; such a client sends away as status 2.

BEGIN;

ALTER TABLE public.presence_devices
    ADD COLUMN IF NOT EXISTS platform text NOT NULL DEFAULT 'web',
    ADD COLUMN IF NOT EXISTS idle boolean NOT NULL DEFAULT false;
ALTER TABLE public.presence_devices DROP CONSTRAINT IF EXISTS presence_devices_platform_check;
ALTER TABLE public.presence_devices ADD CONSTRAINT presence_devices_platform_check
    CHECK (platform IN ('desktop', 'web', 'mobile'));
UPDATE public.presence_devices SET platform = 'mobile' WHERE is_mobile AND platform <> 'mobile';

ALTER TABLE public.profiles
    ADD COLUMN IF NOT EXISTS presence_show_mobile boolean NOT NULL DEFAULT true;
COMMENT ON COLUMN public.profiles.presence_show_mobile IS
  'Others see a phone in place of the status dot while this user is online from phones only.';

-- Presence as others see it, from live devices (150 s) and the chosen status. self_mobile is
-- the phone rule without presence_show_mobile: the user's own view.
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
               AND x.last_seen_at > now() - interval '150 seconds') d
     WHERE up.profile_id = p_profile_id;
$$;

-- 20261113100001 with the state read from presence_state.
CREATE OR REPLACE FUNCTION public.presence_publish(p_profile_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_row     public.user_presence%ROWTYPE;
    v_state   record;
    v_payload jsonb;
    v_target  uuid;
BEGIN
    SELECT * INTO v_row FROM public.user_presence WHERE profile_id = p_profile_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN;
    END IF;

    SELECT * INTO v_state FROM public.presence_state(p_profile_id);

    UPDATE public.user_presence
       SET online = v_state.online,
           is_mobile = v_state.self_mobile,
           last_seen_at = COALESCE(v_state.seen, last_seen_at)
     WHERE profile_id = p_profile_id;

    IF v_state.status = v_row.published_status AND v_state.mobile = v_row.published_mobile THEN
        RETURN;
    END IF;
    IF v_row.published_at > now() - interval '1 second' THEN
        RETURN;
    END IF;

    UPDATE public.user_presence
       SET published_status = v_state.status, published_mobile = v_state.mobile, published_at = now()
     WHERE profile_id = p_profile_id;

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

DROP FUNCTION IF EXISTS public.presence_heartbeat(text, smallint, boolean);
CREATE OR REPLACE FUNCTION public.presence_heartbeat(
    p_device_id text,
    p_status smallint,
    p_is_mobile boolean DEFAULT false,
    p_platform text DEFAULT NULL,
    p_idle boolean DEFAULT false)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_me       uuid := public.get_current_profile_id();
    v_platform text := COALESCE(p_platform, CASE WHEN p_is_mobile THEN 'mobile' ELSE 'web' END);
BEGIN
    IF v_me IS NULL THEN
        RAISE EXCEPTION 'presence_heartbeat: no profile for the caller' USING ERRCODE = '42501';
    END IF;
    IF p_device_id IS NULL OR char_length(p_device_id) NOT BETWEEN 1 AND 64
       OR p_status IS NULL OR p_status NOT BETWEEN 1 AND 4
       OR v_platform NOT IN ('desktop', 'web', 'mobile') THEN
        RAISE EXCEPTION 'presence_heartbeat: invalid device, status or platform' USING ERRCODE = '22023';
    END IF;

    -- At most 20 devices per profile: the oldest gives way.
    DELETE FROM public.presence_devices
     WHERE profile_id = v_me
       AND device_id <> p_device_id
       AND device_id IN (SELECT d.device_id FROM public.presence_devices d
                          WHERE d.profile_id = v_me
                          ORDER BY d.last_seen_at DESC
                          OFFSET 19);

    INSERT INTO public.presence_devices (profile_id, device_id, is_mobile, platform, idle, last_seen_at)
    VALUES (v_me, p_device_id, v_platform = 'mobile', v_platform, COALESCE(p_idle, false), now())
    ON CONFLICT (profile_id, device_id)
    DO UPDATE SET is_mobile = EXCLUDED.is_mobile, platform = EXCLUDED.platform,
                  idle = EXCLUDED.idle, last_seen_at = EXCLUDED.last_seen_at;

    INSERT INTO public.user_presence (profile_id, status)
    VALUES (v_me, p_status)
    ON CONFLICT (profile_id) DO UPDATE SET status = EXCLUDED.status;

    PERFORM public.presence_publish(v_me);
END;
$$;

-- Drops dead devices and publishes every profile whose published state is stale, idle and
-- phone changes held back by the once-a-second limit included.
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
    DELETE FROM public.presence_devices WHERE last_seen_at <= now() - interval '150 seconds';
    FOR v_profile IN
        SELECT up.profile_id
          FROM public.user_presence up
         CROSS JOIN LATERAL public.presence_state(up.profile_id) s
         WHERE up.published_status <> s.status
            OR up.published_mobile <> s.mobile
            OR up.online <> s.online
    LOOP
        PERFORM public.presence_publish(v_profile);
        v_count := v_count + 1;
    END LOOP;
    RETURN v_count;
END;
$$;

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

DROP TRIGGER IF EXISTS presence_show_mobile_changed ON public.profiles;
CREATE TRIGGER presence_show_mobile_changed
    AFTER UPDATE OF presence_show_mobile ON public.profiles
    FOR EACH ROW
    WHEN (OLD.presence_show_mobile IS DISTINCT FROM NEW.presence_show_mobile)
    EXECUTE FUNCTION public.presence_show_mobile_changed();

DO $$
DECLARE
    fn regprocedure;
    grantee text;
BEGIN
    FOR fn IN
        SELECT p.oid::regprocedure FROM pg_proc p
         WHERE p.pronamespace = 'public'::regnamespace
           AND p.proname = 'presence_heartbeat'
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', fn);
    END LOOP;

    FOR fn IN
        SELECT p.oid::regprocedure FROM pg_proc p
         WHERE p.pronamespace = 'public'::regnamespace
           AND p.proname IN ('presence_state', 'presence_publish', 'presence_sweep', 'presence_show_mobile_changed')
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
