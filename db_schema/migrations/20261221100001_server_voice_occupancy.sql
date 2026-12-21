-- Voice occupancy per server: the rail draws a speaker on a server while anyone is in one of its
-- voice channels the viewer can see, as Discord does. Not voice_activities (games in a call).
--
-- voice_channel_occupancy
--   Participants per voice channel, one row while the channel holds anyone. Kept by
--   z_voice_channel_occupancy (AFTER INSERT, DELETE, UPDATE OF channel_id ON
--   voice_channel_participants); no client reads it.
--
-- voice_occupancy_announce(server, channel, active)
--   A channel going from empty to occupied, or back, sends
--   {type: 'voice:occupancy', server_id, channel_id, active} on user:<id> to the server's accepted
--   members who can view the channel: unread:change's audience (channel_viewer_ids for a
--   restricted channel). A joiner to an occupied channel sends nothing. A failed send is a warning:
--   the participant row stands.
--
-- get_voice_occupancy()
--   (server_id, channel_id) of the occupied channels in the caller's accepted servers that the
--   caller can view. Clients read it on start and after a reconnect, and apply voice:occupancy
--   between reads.
--
-- A copy of a server hosted on another instance holds the host's own callers only
-- (VoiceChannelJoin); callers from this instance and from third instances have no row there.
--
-- Replayed by check-upgrade: the trigger is created once, the backfill recounts.

CREATE TABLE IF NOT EXISTS public.voice_channel_occupancy (
    channel_id uuid PRIMARY KEY REFERENCES public.channels(id) ON DELETE CASCADE,
    server_id uuid NOT NULL REFERENCES public.servers(id) ON DELETE CASCADE,
    participants integer NOT NULL CHECK (participants > 0)
);

CREATE INDEX IF NOT EXISTS voice_channel_occupancy_server_id ON public.voice_channel_occupancy (server_id);

ALTER TABLE public.voice_channel_occupancy ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.voice_channel_occupancy OWNER TO postgres;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'voice_channel_occupancy'
                      AND policyname = 'voice_channel_occupancy_service_role') THEN
        CREATE POLICY voice_channel_occupancy_service_role ON public.voice_channel_occupancy
            AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END;
$$;
REVOKE ALL ON public.voice_channel_occupancy FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.voice_channel_occupancy TO service_role;


CREATE OR REPLACE FUNCTION public.voice_occupancy_announce(p_server_id uuid, p_channel_id uuid, p_active boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    PERFORM realtime.send(
        jsonb_build_object('type', 'voice:occupancy', 'server_id', p_server_id,
                           'channel_id', p_channel_id, 'active', p_active),
        'user_event', 'user:' || us.user_id::text, true)
      FROM public.user_servers us
     WHERE us.server_id = p_server_id
       AND us.status = 'accepted'
       AND (NOT (SELECT public.channel_is_restricted(p_channel_id))
            OR us.user_id IN (SELECT public.channel_viewer_ids(p_channel_id)));
EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'voice_occupancy_announce(%, %): %', p_server_id, p_channel_id, SQLERRM;
END;
$$;

ALTER FUNCTION public.voice_occupancy_announce(uuid, uuid, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.voice_occupancy_announce(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.voice_occupancy_announce(uuid, uuid, boolean) TO service_role;


-- Concurrent leaves of a two-person channel serialise on the row: the second sees participants = 1,
-- deletes it and announces. A join racing the last leave waits on the deleted row and inserts anew.
CREATE OR REPLACE FUNCTION public.voice_channel_occupancy_track()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_left uuid;
    v_joined uuid;
    v_server uuid;
    v_inserted boolean;
BEGIN
    IF TG_OP = 'INSERT' THEN
        v_joined := NEW.channel_id;
    ELSIF TG_OP = 'DELETE' THEN
        v_left := OLD.channel_id;
    ELSIF NEW.channel_id IS DISTINCT FROM OLD.channel_id THEN
        v_left := OLD.channel_id;
        v_joined := NEW.channel_id;
    ELSE
        RETURN NULL;
    END IF;

    IF v_left IS NOT NULL THEN
        UPDATE public.voice_channel_occupancy
           SET participants = participants - 1
         WHERE channel_id = v_left AND participants > 1;
        IF NOT FOUND THEN
            DELETE FROM public.voice_channel_occupancy WHERE channel_id = v_left
            RETURNING server_id INTO v_server;
            IF v_server IS NOT NULL THEN
                PERFORM public.voice_occupancy_announce(v_server, v_left, false);
            END IF;
        END IF;
    END IF;

    IF v_joined IS NOT NULL THEN
        v_server := NULL;
        INSERT INTO public.voice_channel_occupancy AS o (channel_id, server_id, participants)
        SELECT c.id, c.server_id, 1
          FROM public.channels c
         WHERE c.id = v_joined AND c.server_id IS NOT NULL
        ON CONFLICT (channel_id) DO UPDATE SET participants = o.participants + 1
        RETURNING o.server_id, (o.xmax = 0) INTO v_server, v_inserted;
        IF v_inserted THEN
            PERFORM public.voice_occupancy_announce(v_server, v_joined, true);
        END IF;
    END IF;

    RETURN NULL;
END;
$$;

ALTER FUNCTION public.voice_channel_occupancy_track() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.voice_channel_occupancy_track() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgname = 'z_voice_channel_occupancy'
           AND tgrelid = 'public.voice_channel_participants'::regclass
    ) THEN
        CREATE TRIGGER z_voice_channel_occupancy
            AFTER INSERT OR DELETE OR UPDATE OF channel_id ON public.voice_channel_participants
            FOR EACH ROW EXECUTE FUNCTION public.voice_channel_occupancy_track();
    END IF;
END;
$$;

-- After the trigger: its lock holds participant writes until commit, so the count is exact.
INSERT INTO public.voice_channel_occupancy AS o (channel_id, server_id, participants)
SELECT c.id, c.server_id, count(*)
  FROM public.voice_channel_participants v
  JOIN public.channels c ON c.id = v.channel_id
 WHERE c.server_id IS NOT NULL
 GROUP BY c.id, c.server_id
ON CONFLICT (channel_id) DO UPDATE SET participants = EXCLUDED.participants;

DELETE FROM public.voice_channel_occupancy o
 WHERE NOT EXISTS (SELECT 1 FROM public.voice_channel_participants v WHERE v.channel_id = o.channel_id);


CREATE OR REPLACE FUNCTION public.get_voice_occupancy()
RETURNS TABLE (server_id uuid, channel_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT o.server_id, o.channel_id
      FROM public.voice_channel_occupancy o
      JOIN public.user_servers us
        ON us.server_id = o.server_id
       AND us.status = 'accepted'
       AND us.user_id = public.get_current_profile_id()
     WHERE NOT public.channel_is_restricted(o.channel_id)
        OR public.can_view_channel(us.user_id, o.channel_id);
$$;

ALTER FUNCTION public.get_voice_occupancy() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_voice_occupancy() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_voice_occupancy() TO authenticated, service_role;
