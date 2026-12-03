-- Federated activity notices: order of a host's sessions, and the group a notice belongs to.
--
--   receive_remote_activity_notice   as 20261130100001_federated_activities.sql. A start from a host
--                                    ends only the sessions of that host here that started no later
--                                    than it, at its start; a notice of a session that started before
--                                    another of the host's here is stored ended, at that later start at
--                                    the latest, and answers 'ended'. A delayed notice of an earlier
--                                    session ended the current one, which then answered 'ended' to
--                                    every later notice.
--   activity_notice_conversation     as 20261130100001_federated_activities.sql. A group is one of the
--                                    author's active groups: by the host's conversation id, else one
--                                    whose active participants are exactly the author and the local
--                                    recipients and that maps no other conversation id, as
--                                    get_or_create_federated_group_conversation matches. A superset
--                                    of the participants matched, so a notice reached a larger group.
--                                    The scan reads the author's participations
--                                    (idx_conversation_participants_user), not every group.
--   remote_activity_sessions_conversation_started, remote_activity_sessions_channel_started
--                                    the host's sessions of a conversation or channel by start
--
-- Converges by state: rerunning changes nothing.

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS remote_activity_sessions_conversation_started
    ON public.remote_activity_sessions (conversation_id, host_domain, started_at)
    WHERE conversation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS remote_activity_sessions_channel_started
    ON public.remote_activity_sessions (channel_id, host_domain, started_at)
    WHERE channel_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.receive_remote_activity_notice(p_notice jsonb)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_session uuid := (p_notice ->> 'session')::uuid;
    v_message uuid := (p_notice ->> 'message')::uuid;
    v_host text := lower(p_notice ->> 'host');
    v_conversation uuid := (p_notice ->> 'conversation_id')::uuid;
    v_channel uuid := (p_notice ->> 'channel_id')::uuid;
    v_server uuid;
    v_app jsonb := p_notice -> 'app';
    v_players uuid[] := (ARRAY(SELECT jsonb_array_elements_text(coalesce(p_notice -> 'players', '[]'::jsonb))::uuid))[1:16];
    v_played uuid[] := (ARRAY(SELECT jsonb_array_elements_text(coalesce(p_notice -> 'played', '[]'::jsonb))::uuid))[1:16];
    v_versions integer[] := CASE WHEN jsonb_typeof(p_notice -> 'relay_versions') = 'array'
                                 THEN ARRAY(SELECT jsonb_array_elements_text(p_notice -> 'relay_versions')::int) END;
    v_ended boolean := p_notice ->> 'status' = 'ended';
    v_started timestamptz := least(coalesce((p_notice ->> 'started_at')::timestamptz, now()), now());
    v_row public.remote_activity_sessions;
    v_old uuid;
    v_newer timestamptz;
    v_end timestamptz;
BEGIN
    IF v_session IS NULL OR v_message IS NULL OR v_host IS NULL OR (v_conversation IS NULL) = (v_channel IS NULL) THEN
        RETURN 'conflict';
    END IF;
    IF v_channel IS NOT NULL THEN
        SELECT ch.server_id INTO v_server FROM public.channels ch WHERE ch.id = v_channel;
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('activity:' || coalesce(v_conversation, v_channel)::text, 0));

    SELECT * INTO v_row FROM public.remote_activity_sessions WHERE id = v_session FOR UPDATE;
    IF FOUND THEN
        IF v_row.host_domain <> v_host
           OR v_row.conversation_id IS DISTINCT FROM v_conversation
           OR v_row.channel_id IS DISTINCT FROM v_channel THEN
            RETURN 'conflict';
        END IF;
        IF v_row.status = 'ended' THEN
            RETURN 'ended';
        END IF;
        IF v_ended THEN
            PERFORM public.remote_activity_session_end(v_session, (p_notice ->> 'ended_at')::timestamptz,
                                                       v_played, (p_notice ->> 'played_count')::int);
            RETURN 'ended';
        END IF;
        UPDATE public.remote_activity_sessions
           SET players = v_players,
               player_count = greatest(cardinality(v_players), least(coalesce((p_notice ->> 'player_count')::int, 0), 1000)),
               relay_url = coalesce(p_notice ->> 'relay_url', relay_url),
               relay_versions = CASE WHEN cardinality(v_versions) > 0 THEN v_versions ELSE relay_versions END,
               last_heard_at = now()
         WHERE id = v_session;
        RETURN 'stored';
    END IF;

    -- A system row of this id that is not this session's notice.
    IF EXISTS (SELECT 1 FROM public.messages m
                WHERE m.id = v_message
                  AND (m.metadata ->> 'session_id' IS DISTINCT FROM v_session::text
                       OR m.conversation_id IS DISTINCT FROM v_conversation
                       OR m.channel_id IS DISTINCT FROM v_channel)) THEN
        RETURN 'conflict';
    END IF;

    -- A host runs one session per conversation or channel: a start from it ends the sessions it
    -- held here that started no later, and a notice of a session older than one held here arrives
    -- late and is stored as ended.
    IF v_conversation IS NOT NULL THEN
        SELECT min(r.started_at) INTO v_newer FROM public.remote_activity_sessions r
         WHERE r.conversation_id = v_conversation AND r.host_domain = v_host AND r.started_at > v_started;
    ELSE
        SELECT min(r.started_at) INTO v_newer FROM public.remote_activity_sessions r
         WHERE r.channel_id = v_channel AND r.host_domain = v_host AND r.started_at > v_started;
    END IF;
    IF v_newer IS NOT NULL THEN
        -- Ended by the newer start at the latest.
        v_end := least(greatest(coalesce((p_notice ->> 'ended_at')::timestamptz, v_newer), v_started), v_newer, now());
    ELSE
        FOR v_old IN
            SELECT r.id FROM public.remote_activity_sessions r
             WHERE r.status = 'active' AND r.host_domain = v_host
               AND (r.conversation_id = v_conversation OR r.channel_id = v_channel)
               AND r.started_at <= v_started
        LOOP
            PERFORM public.remote_activity_session_end(v_old, v_started);
        END LOOP;
    END IF;

    INSERT INTO public.messages (id, conversation_id, channel_id, content, is_system, created_at, federation_status, metadata)
    VALUES (v_message, v_conversation, v_channel,
            jsonb_build_array(jsonb_build_object('type', 'text', 'text', 'started ' || (v_app ->> 'name'))),
            true,
            least(coalesce((p_notice ->> 'created_at')::timestamptz, v_started), now()),
            'completed',
            jsonb_build_object('type', 'activity_started', 'actor_id', (p_notice ->> 'started_by')::uuid,
                               'app_id', v_app ->> 'id', 'app_name', v_app ->> 'name',
                               'started_at', v_started, 'session_id', v_session, 'host', v_host,
                               'federated', true, 'ap_id', p_notice ->> 'ap_id', 'from_domain', v_host))
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.remote_activity_sessions (
        id, host_domain, context, conversation_id, channel_id, server_id,
        app_id, app_name, app_builtin, app_version, app_entry_sha, min_players, max_players,
        started_by, message_id, ap_id, players, player_count, relay_url, relay_versions, started_at,
        status, ended_at)
    VALUES (
        v_session, v_host, p_notice ->> 'context', v_conversation, v_channel, v_server,
        v_app ->> 'id', v_app ->> 'name', coalesce((v_app ->> 'builtin')::boolean, false),
        v_app ->> 'version', v_app ->> 'entry_sha',
        coalesce((v_app ->> 'min_players')::smallint, 1), coalesce((v_app ->> 'max_players')::smallint, 16),
        (p_notice ->> 'started_by')::uuid, v_message, p_notice ->> 'ap_id', v_players,
        greatest(cardinality(v_players), least(coalesce((p_notice ->> 'player_count')::int, 0), 1000)),
        p_notice ->> 'relay_url', v_versions,
        v_started,
        CASE WHEN v_newer IS NULL THEN 'active' ELSE 'ended' END, v_end);

    -- The system row is rewritten as remote_activity_session_end does.
    IF v_newer IS NOT NULL THEN
        UPDATE public.remote_activity_sessions
           SET players = '{}', player_count = 0,
               played = v_played,
               played_count = greatest(least(coalesce((p_notice ->> 'played_count')::int, 0), 100000), cardinality(v_played))
         WHERE id = v_session
        RETURNING * INTO v_row;
        UPDATE public.messages m
           SET content = jsonb_build_array(jsonb_build_object('type', 'text', 'text', 'played ' || v_row.app_name)),
               metadata = m.metadata || jsonb_build_object(
                   'type', 'activity_ended',
                   'ended_at', v_end,
                   'duration_seconds', greatest(0, extract(epoch FROM v_end - v_row.started_at))::int,
                   'players', to_jsonb(v_row.played),
                   'player_count', v_row.played_count)
         WHERE m.id = v_message
           AND m.is_system
           AND m.metadata ->> 'type' = 'activity_started'
           AND m.metadata ->> 'session_id' = v_session::text;
        RETURN 'ended';
    END IF;

    IF v_ended THEN
        PERFORM public.remote_activity_session_end(v_session, (p_notice ->> 'ended_at')::timestamptz,
                                                   v_played, (p_notice ->> 'played_count')::int);
        RETURN 'ended';
    END IF;
    RETURN 'stored';
END;
$$;
REVOKE ALL ON FUNCTION public.receive_remote_activity_notice(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.receive_remote_activity_notice(jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.activity_notice_conversation(
    p_author uuid,
    p_locals uuid[],
    p_remote_conversation text,
    p_group boolean
)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_id uuid;
    v_all uuid[];
BEGIN
    IF p_author IS NULL OR coalesce(cardinality(p_locals), 0) = 0 THEN
        RETURN NULL;
    END IF;
    IF p_group THEN
        IF p_remote_conversation IS NOT NULL THEN
            SELECT c.id INTO v_id
              FROM public.conversation_participants a
              JOIN public.conversations c ON c.id = a.conversation_id
             WHERE a.user_id = p_author AND a.left_at IS NULL
               AND c.type = 'group' AND c.metadata ->> 'remote_conversation_id' = p_remote_conversation
             ORDER BY c.created_at
             LIMIT 1;
        END IF;
        IF v_id IS NULL THEN
            v_all := ARRAY(SELECT DISTINCT u FROM unnest(p_locals || p_author) u WHERE u IS NOT NULL ORDER BY 1);
            SELECT c.id INTO v_id
              FROM public.conversation_participants a
              JOIN public.conversations c ON c.id = a.conversation_id
             WHERE a.user_id = p_author AND a.left_at IS NULL
               AND c.type = 'group'
               AND (p_remote_conversation IS NULL OR c.metadata ->> 'remote_conversation_id' IS NULL)
               AND ARRAY(SELECT cp.user_id FROM public.conversation_participants cp
                          WHERE cp.conversation_id = c.id AND cp.left_at IS NULL ORDER BY 1) = v_all
             ORDER BY c.created_at
             LIMIT 1;
        END IF;
        RETURN v_id;
    END IF;

    SELECT c.id INTO v_id FROM public.conversations c
     WHERE c.type = 'direct'
       AND EXISTS (SELECT 1 FROM public.conversation_participants a
                    WHERE a.conversation_id = c.id AND a.user_id = p_author AND a.left_at IS NULL)
       AND EXISTS (SELECT 1 FROM public.conversation_participants b
                    WHERE b.conversation_id = c.id AND b.user_id = p_locals[1] AND b.left_at IS NULL)
     ORDER BY c.created_at
     LIMIT 1;
    RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.activity_notice_conversation(uuid, uuid[], text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activity_notice_conversation(uuid, uuid[], text, boolean) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
