-- A voice channel's play-together session belongs to the channel: its call and its chat share it, and
-- nobody needs to be in the call to start, join or stay in it.
--
--   activity_join_refusal      as 20261130100001_federated_activities.sql. A voice channel refuses
--                              NOT_FOUND (cannot view it) and MEMBER_TIMED_OUT as a text channel does,
--                              and CANNOT_SEND only to a profile with neither a voice_channel_participants
--                              row for it nor SEND_MESSAGES in it. NOT_IN_CALL is no longer answered.
--                              Start, the relay's admission and its 30 s readmit read this: a player
--                              who can send stays in the game after leaving the call; one admitted by
--                              the call alone is refused CANNOT_SEND at the readmit after leaving it.
--                              Profiles of other instances meet the same rule.
--   broadcast_voice_game()     AFTER INSERT OR UPDATE OF status on activity_sessions, for context
--                              voice: a start, and a change of status, are announced as
--                              voice-channel-event {event: game, channelId, serverId, session} on the
--                              channel's voice topic, voice-channel:<channel> when channel_is_restricted,
--                              else voice-channels:<server>, as broadcast_voice_activity announces
--                              watch together. session is activity_session_json of the row; the
--                              reader's refusal is absent.
--
-- get_activity_sessions and get_activity_session keep NOT_IN_CALL among the refusals they list; it is
-- no longer produced.
--
-- Converges by state: rerunning changes nothing.

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.activity_join_refusal(
    p_profile uuid,
    p_conversation uuid,
    p_channel uuid,
    p_starting boolean DEFAULT false
)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_kind text;
    v_server uuid;
    v_local boolean;
    v_federated boolean;
    v_profile_local boolean;
    v_suspended boolean;
    v_domain text;
BEGIN
    IF (p_conversation IS NULL) = (p_channel IS NULL) THEN
        RETURN 'ACTIVITY_CONTEXT';
    END IF;
    SELECT coalesce(p.is_local, false), coalesce(p.is_suspended, false), p.domain
      INTO v_profile_local, v_suspended, v_domain
      FROM public.profiles p WHERE p.id = p_profile;
    IF NOT FOUND OR v_suspended THEN
        RETURN 'NOT_FOUND';
    END IF;
    IF NOT v_profile_local AND public.activity_domain_blocked(v_domain) THEN
        RETURN 'NOT_FOUND';
    END IF;

    IF p_conversation IS NOT NULL THEN
        IF NOT public.is_conversation_participant(p_conversation, p_profile) THEN
            RETURN 'NOT_FOUND';
        END IF;
        v_kind := public.activity_context_kind(p_conversation, NULL);
        IF v_kind IS NULL THEN
            RETURN 'NOT_FOUND';
        END IF;
        IF v_kind = 'direct' AND public.dm_conversation_blocked(p_conversation, p_profile) THEN
            RETURN 'NOT_FOUND';
        END IF;
        RETURN NULL;
    END IF;

    IF NOT coalesce(public.can_view_channel(p_profile, p_channel), false) THEN
        RETURN 'NOT_FOUND';
    END IF;
    SELECT ch.server_id, coalesce(s.is_local_server, true), coalesce(s.federation_enabled, false)
      INTO v_server, v_local, v_federated
      FROM public.channels ch JOIN public.servers s ON s.id = ch.server_id
     WHERE ch.id = p_channel;
    IF NOT v_local THEN
        RETURN 'SERVER_NOT_LOCAL';
    END IF;
    IF NOT v_profile_local AND NOT v_federated THEN
        RETURN 'NOT_FOUND';
    END IF;
    v_kind := public.activity_context_kind(NULL, p_channel);
    IF v_kind IS NULL THEN
        RETURN 'CHANNEL_TYPE';
    END IF;
    IF EXISTS (SELECT 1 FROM public.server_member_timeouts t
                WHERE t.server_id = v_server AND t.user_id = p_profile AND t.until > now()) THEN
        RETURN 'MEMBER_TIMED_OUT';
    END IF;
    -- A voice channel's call admits without SEND_MESSAGES.
    IF v_kind = 'voice' AND EXISTS (
            SELECT 1 FROM public.voice_channel_participants vp
             WHERE vp.channel_id = p_channel AND vp.user_id = p_profile) THEN
        RETURN NULL;
    END IF;
    IF NOT public.has_permission(p_profile, v_server, 'SEND_MESSAGES', p_channel) THEN
        RETURN 'CANNOT_SEND';
    END IF;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.activity_join_refusal(uuid, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activity_join_refusal(uuid, uuid, uuid, boolean) TO service_role;

CREATE OR REPLACE FUNCTION public.broadcast_voice_game()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND OLD.status IS NOT DISTINCT FROM NEW.status THEN
        RETURN NULL;
    END IF;
    PERFORM realtime.send(
        jsonb_build_object(
            'event', 'game',
            'channelId', NEW.channel_id,
            'serverId', NEW.server_id,
            'session', public.activity_session_json(NEW)),
        'voice-channel-event',
        CASE WHEN public.channel_is_restricted(NEW.channel_id) IS DISTINCT FROM false
             THEN 'voice-channel:' || NEW.channel_id::text
             ELSE 'voice-channels:' || NEW.server_id::text END,
        true);
    RETURN NULL;
EXCEPTION WHEN OTHERS THEN
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS broadcast_voice_game ON public.activity_sessions;
CREATE TRIGGER broadcast_voice_game
    AFTER INSERT OR UPDATE OF status ON public.activity_sessions
    FOR EACH ROW
    WHEN (NEW.context = 'voice' AND NEW.channel_id IS NOT NULL AND NEW.server_id IS NOT NULL)
    EXECUTE FUNCTION public.broadcast_voice_game();

DO $$
DECLARE
    grantee text;
BEGIN
    REVOKE ALL ON FUNCTION public.broadcast_voice_game() FROM PUBLIC, anon, authenticated;
    FOREACH grantee IN ARRAY ARRAY['postgres', 'supabase_admin', 'service_role'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = grantee) THEN
            EXECUTE format('GRANT EXECUTE ON FUNCTION public.broadcast_voice_game() TO %I', grantee);
        END IF;
    END LOOP;
END;
$$;

COMMIT;
