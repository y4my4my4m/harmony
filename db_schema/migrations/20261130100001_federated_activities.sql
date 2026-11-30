-- Play together with players on other instances (federation-backend src/activities/federation.ts).
--
-- Hosting: a session runs on the instance holding its conversation or channel. A channel of a
-- server hosted elsewhere never hosts (SERVER_NOT_LOCAL); a member there starts through the
-- server's instance (start_activity_session_as). A direct or group conversation hosts on the
-- starter's instance.
--
-- activity_join_refusal admits profiles of other instances. NOT_LOCAL_ACCOUNT is no longer
-- answered. A suspended profile, a profile whose domain is blocked and, in a channel, any remote
-- profile while the server has federation off are NOT_FOUND. Every other rule is the one a local
-- member meets.
--
-- remote_activity_sessions, sessions hosted elsewhere in conversations and channel copies here,
-- written from the host's notices (receive_remote_activity_notice), service_role only:
--   id               the host's session id
--   host_domain      the instance hosting it; relay_url names a socket on that host
--   app_*            the host's app: id, name, built-in or package, package version and entry
--                    SHA-256 (hex), player bounds
--   players          local profiles of the players connected now (at most 16 named);
--                    player_count all of them
--   played           local profiles of everyone who played (at most 16); played_count all
--   last_heard_at    the latest notice; an active row unheard of for 12 minutes counts as ended
--                    and is ended by the next reap
-- At most one active row per conversation or channel and host; a newer start from the same host
-- ends the older one.
--
-- get_activity_sessions and get_activity_session answer remote rows beside local ones, with
-- host (the host domain; absent on local rows), member_count and remote {app_builtin,
-- app_version, app_entry_sha, relay_versions}. Their refusal is this instance's view; the host
-- decides the join.
--
-- start_activity_session answers an active remote session of the conversation as existing. Its
-- system row carries session_id from the insert. A session with participants or members on other
-- instances gets an activity_session_outbox row:
--   due_at     when the federation backend next sends the notice
--   sent_at    when it last did; announced: the Create went out, later sends are Updates
--   dirty      the players changed since the last claim
-- A member change makes the row due 20 seconds after the previous send; the end makes it due at
-- once; a sent active session is due again 5 minutes later. Rows of ended sessions go once sent.
--
-- Service role:
--   activity_session_start(profile, app, conversation, channel, remote)  shared body of the starts
--   start_activity_session_as(profile, app, channel)   a start by a member of another instance;
--       also refused (ACTIVITY_RATE_LIMITED) past 30 starts in 10 minutes by that instance
--   activity_outbox_claim(limit)        due rows, leased for 60 seconds
--   activity_outbox_sent(session, ended)
--   activity_session_notice(session)    what a notice of the session says
--   activity_notice_conversation(author, locals, remote_conversation, group)
--       the conversation a direct notice belongs to; never creates one
--   receive_remote_activity_notice(notice)   stores a host's notice; returns stored, ended, stale
--       or conflict
--
-- Converges by state: rerunning changes nothing.

BEGIN;

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- Admission
-- ---------------------------------------------------------------------------

-- True for a domain blocked here, or a subdomain of one (BlockedInstancesCache.isBlocked).
CREATE OR REPLACE FUNCTION public.activity_domain_blocked(p_domain text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT p_domain IS NULL OR btrim(p_domain) = ''
        OR EXISTS (SELECT 1 FROM public.federated_instances fi
                    WHERE fi.is_blocked IS TRUE
                      AND (lower(p_domain) = lower(fi.domain) OR lower(p_domain) LIKE '%.' || lower(fi.domain)))
        OR EXISTS (SELECT 1 FROM public.blocked_instances b
                    WHERE lower(p_domain) = lower(b.domain) OR lower(p_domain) LIKE '%.' || lower(b.domain))
$$;
REVOKE ALL ON FUNCTION public.activity_domain_blocked(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activity_domain_blocked(text) TO service_role;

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
    IF v_kind = 'voice' AND NOT EXISTS (
            SELECT 1 FROM public.voice_channel_participants vp
             WHERE vp.channel_id = p_channel AND vp.user_id = p_profile) THEN
        RETURN 'NOT_IN_CALL';
    END IF;
    IF v_kind = 'channel'
       AND NOT public.has_permission(p_profile, v_server, 'SEND_MESSAGES', p_channel) THEN
        RETURN 'CANNOT_SEND';
    END IF;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.activity_join_refusal(uuid, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activity_join_refusal(uuid, uuid, uuid, boolean) TO service_role;

-- ---------------------------------------------------------------------------
-- Sessions hosted elsewhere
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.remote_activity_sessions (
    id uuid NOT NULL PRIMARY KEY,
    host_domain text NOT NULL,
    context text NOT NULL,
    conversation_id uuid REFERENCES public.conversations(id) ON DELETE CASCADE,
    channel_id uuid REFERENCES public.channels(id) ON DELETE CASCADE,
    server_id uuid REFERENCES public.servers(id) ON DELETE CASCADE,
    app_id text NOT NULL,
    app_name text NOT NULL,
    app_builtin boolean NOT NULL,
    app_version text,
    app_entry_sha text,
    min_players smallint NOT NULL DEFAULT 1,
    max_players smallint NOT NULL DEFAULT 16,
    started_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
    message_id uuid,
    ap_id text NOT NULL,
    status text NOT NULL DEFAULT 'active',
    players uuid[] NOT NULL DEFAULT '{}',
    player_count integer NOT NULL DEFAULT 0,
    played uuid[] NOT NULL DEFAULT '{}',
    played_count integer NOT NULL DEFAULT 0,
    relay_url text NOT NULL,
    relay_versions integer[] NOT NULL,
    started_at timestamp with time zone NOT NULL,
    ended_at timestamp with time zone,
    last_heard_at timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT remote_activity_sessions_host CHECK (host_domain ~ '^[a-z0-9.-]{1,253}(:[0-9]{1,5})?$'),
    CONSTRAINT remote_activity_sessions_context CHECK (context IN ('direct', 'group', 'channel', 'voice')),
    CONSTRAINT remote_activity_sessions_target CHECK (
        (conversation_id IS NOT NULL AND channel_id IS NULL AND server_id IS NULL AND context IN ('direct', 'group'))
        OR (channel_id IS NOT NULL AND conversation_id IS NULL AND server_id IS NOT NULL
            AND context IN ('channel', 'voice'))),
    CONSTRAINT remote_activity_sessions_app CHECK (
        app_id ~ '^[a-z][a-z0-9-]{1,39}$'
        AND char_length(app_name) BETWEEN 1 AND 60
        AND (app_version IS NULL OR app_version ~ '^\d{1,4}\.\d{1,4}\.\d{1,6}$')
        AND (app_entry_sha IS NULL OR app_entry_sha ~ '^[0-9a-f]{64}$')
        AND (app_builtin OR app_entry_sha IS NOT NULL)),
    CONSTRAINT remote_activity_sessions_players CHECK (
        min_players >= 1 AND max_players <= 64 AND min_players <= max_players
        AND cardinality(players) <= 16 AND cardinality(played) <= 16
        AND player_count BETWEEN 0 AND 1000 AND played_count BETWEEN 0 AND 100000),
    CONSTRAINT remote_activity_sessions_status CHECK (status IN ('active', 'ended')),
    CONSTRAINT remote_activity_sessions_ended CHECK ((status = 'ended') = (ended_at IS NOT NULL)),
    CONSTRAINT remote_activity_sessions_relay CHECK (
        relay_url ~ '^wss?://' AND char_length(relay_url) <= 2048
        AND cardinality(relay_versions) BETWEEN 1 AND 8),
    CONSTRAINT remote_activity_sessions_ap_id CHECK (ap_id ~ '^https?://' AND char_length(ap_id) <= 2048)
);

CREATE UNIQUE INDEX IF NOT EXISTS remote_activity_sessions_active_conversation
    ON public.remote_activity_sessions (conversation_id, host_domain)
    WHERE status = 'active' AND conversation_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS remote_activity_sessions_active_channel
    ON public.remote_activity_sessions (channel_id, host_domain)
    WHERE status = 'active' AND channel_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS remote_activity_sessions_heard
    ON public.remote_activity_sessions (last_heard_at) WHERE status = 'active';

ALTER TABLE public.remote_activity_sessions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS remote_activity_sessions_service ON public.remote_activity_sessions;
CREATE POLICY remote_activity_sessions_service ON public.remote_activity_sessions
    FOR ALL TO service_role USING (true) WITH CHECK (true);
REVOKE ALL ON public.remote_activity_sessions FROM anon, authenticated;
GRANT ALL ON public.remote_activity_sessions TO service_role;

-- The client shape of a remote session, as activity_session_json shapes a local one.
CREATE OR REPLACE FUNCTION public.remote_activity_session_json(p_session public.remote_activity_sessions)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT jsonb_build_object(
        'id', p_session.id,
        'app_id', p_session.app_id,
        'app_name', p_session.app_name,
        'max_players', p_session.max_players,
        'min_players', p_session.min_players,
        'context', p_session.context,
        'conversation_id', p_session.conversation_id,
        'channel_id', p_session.channel_id,
        'server_id', p_session.server_id,
        'started_by', p_session.started_by,
        'host_id', NULL,
        'message_id', p_session.message_id,
        'status', CASE WHEN p_session.status = 'active'
                        AND p_session.last_heard_at < now() - interval '12 minutes'
                       THEN 'ended' ELSE p_session.status END,
        'started_at', p_session.started_at,
        'ended_at', p_session.ended_at,
        'members', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                       'id', p.id, 'username', p.username, 'display_name', p.display_name,
                       'avatar_url', p.avatar_url) ORDER BY m.ord)
              FROM unnest(p_session.players) WITH ORDINALITY AS m(id, ord)
              JOIN public.profiles p ON p.id = m.id), '[]'::jsonb),
        'member_count', p_session.player_count,
        'played_count', p_session.played_count,
        'host', p_session.host_domain,
        'remote', jsonb_build_object(
            'app_builtin', p_session.app_builtin,
            'app_version', p_session.app_version,
            'app_entry_sha', p_session.app_entry_sha,
            'relay_versions', to_jsonb(p_session.relay_versions)))
$$;
REVOKE ALL ON FUNCTION public.remote_activity_session_json(public.remote_activity_sessions) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.remote_activity_session_json(public.remote_activity_sessions) TO service_role;

-- Rewrites the system row of a remote session that ended, as activity_session_finish rewrites a
-- local one.
CREATE OR REPLACE FUNCTION public.remote_activity_session_end(
    p_session uuid,
    p_ended_at timestamptz,
    p_played uuid[] DEFAULT NULL,
    p_played_count integer DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_row public.remote_activity_sessions;
    v_ended timestamptz;
BEGIN
    SELECT * INTO v_row FROM public.remote_activity_sessions WHERE id = p_session FOR UPDATE;
    IF NOT FOUND OR v_row.status <> 'active' THEN
        RETURN false;
    END IF;
    v_ended := least(greatest(coalesce(p_ended_at, now()), v_row.started_at), now());
    UPDATE public.remote_activity_sessions
       SET status = 'ended', ended_at = v_ended, players = '{}', player_count = 0,
           played = (coalesce(p_played, played))[1:16],
           played_count = greatest(coalesce(p_played_count, played_count), cardinality((coalesce(p_played, played))[1:16]))
     WHERE id = p_session
     RETURNING * INTO v_row;

    IF v_row.message_id IS NOT NULL THEN
        UPDATE public.messages m
           SET content = jsonb_build_array(jsonb_build_object('type', 'text', 'text', 'played ' || v_row.app_name)),
               metadata = m.metadata || jsonb_build_object(
                   'type', 'activity_ended',
                   'ended_at', v_ended,
                   'duration_seconds', greatest(0, extract(epoch FROM v_ended - v_row.started_at))::int,
                   'players', to_jsonb(v_row.played),
                   'player_count', v_row.played_count)
         WHERE m.id = v_row.message_id
           AND m.is_system
           AND m.metadata ->> 'type' = 'activity_started'
           AND m.metadata ->> 'session_id' = p_session::text;
    END IF;
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.remote_activity_session_end(uuid, timestamptz, uuid[], integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.remote_activity_session_end(uuid, timestamptz, uuid[], integer) TO service_role;

-- The conversation a host's direct notice belongs to: a group by the host's conversation id
-- (metadata.remote_conversation_id) or by its exact participants, a direct conversation by its two
-- accounts. The author must be an active participant. NULL when none exists.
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
            SELECT c.id INTO v_id FROM public.conversations c
             WHERE c.type = 'group' AND c.metadata ->> 'remote_conversation_id' = p_remote_conversation
             LIMIT 1;
        END IF;
        IF v_id IS NULL THEN
            v_all := ARRAY(SELECT DISTINCT u FROM unnest(p_locals || p_author) u ORDER BY 1);
            SELECT c.id INTO v_id FROM public.conversations c
             WHERE c.type = 'group'
               AND (SELECT array_agg(cp.user_id ORDER BY cp.user_id) FROM public.conversation_participants cp
                     WHERE cp.conversation_id = c.id AND cp.left_at IS NULL) @> v_all
               AND EXISTS (SELECT 1 FROM public.conversation_participants cp
                            WHERE cp.conversation_id = c.id AND cp.user_id = p_author AND cp.left_at IS NULL)
             ORDER BY c.created_at
             LIMIT 1;
        END IF;
    ELSE
        SELECT c.id INTO v_id FROM public.conversations c
         WHERE c.type = 'direct'
           AND EXISTS (SELECT 1 FROM public.conversation_participants a
                        WHERE a.conversation_id = c.id AND a.user_id = p_author AND a.left_at IS NULL)
           AND EXISTS (SELECT 1 FROM public.conversation_participants b
                        WHERE b.conversation_id = c.id AND b.user_id = p_locals[1] AND b.left_at IS NULL)
         ORDER BY c.created_at
         LIMIT 1;
    END IF;
    IF v_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.conversation_participants cp
                                    WHERE cp.conversation_id = v_id AND cp.user_id = p_author AND cp.left_at IS NULL) THEN
        RETURN NULL;
    END IF;
    RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.activity_notice_conversation(uuid, uuid[], text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activity_notice_conversation(uuid, uuid[], text, boolean) TO service_role;

-- p_notice: session, message, ap_id, host, context, conversation_id | channel_id, started_by,
-- status, app {id, name, builtin, version, entry_sha, min_players, max_players}, players uuid[],
-- player_count, played uuid[], played_count, started_at, ended_at, relay_url, relay_versions,
-- created_at (of the system row). The federation backend has checked the sender and resolved
-- every id to this instance's rows.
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

    -- A newer start from the same host replaces the one it held here.
    FOR v_old IN
        SELECT r.id FROM public.remote_activity_sessions r
         WHERE r.status = 'active' AND r.host_domain = v_host
           AND (r.conversation_id = v_conversation OR r.channel_id = v_channel)
    LOOP
        PERFORM public.remote_activity_session_end(v_old, now());
    END LOOP;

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
        started_by, message_id, ap_id, players, player_count, relay_url, relay_versions, started_at)
    VALUES (
        v_session, v_host, p_notice ->> 'context', v_conversation, v_channel, v_server,
        v_app ->> 'id', v_app ->> 'name', coalesce((v_app ->> 'builtin')::boolean, false),
        v_app ->> 'version', v_app ->> 'entry_sha',
        coalesce((v_app ->> 'min_players')::smallint, 1), coalesce((v_app ->> 'max_players')::smallint, 16),
        (p_notice ->> 'started_by')::uuid, v_message, p_notice ->> 'ap_id', v_players,
        greatest(cardinality(v_players), least(coalesce((p_notice ->> 'player_count')::int, 0), 1000)),
        p_notice ->> 'relay_url', v_versions,
        v_started);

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

-- ---------------------------------------------------------------------------
-- Outbox
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.activity_session_outbox (
    session_id uuid NOT NULL PRIMARY KEY REFERENCES public.activity_sessions(id) ON DELETE CASCADE,
    due_at timestamp with time zone NOT NULL DEFAULT now(),
    sent_at timestamp with time zone,
    announced boolean NOT NULL DEFAULT false,
    dirty boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS activity_session_outbox_due ON public.activity_session_outbox (due_at);

ALTER TABLE public.activity_session_outbox ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS activity_session_outbox_service ON public.activity_session_outbox;
CREATE POLICY activity_session_outbox_service ON public.activity_session_outbox
    FOR ALL TO service_role USING (true) WITH CHECK (true);
REVOKE ALL ON public.activity_session_outbox FROM anon, authenticated;
GRANT ALL ON public.activity_session_outbox TO service_role;

-- True when a session here has someone on another instance to tell: a participant of the
-- conversation, or an accepted member of a server that federates.
CREATE OR REPLACE FUNCTION public.activity_session_federates(p_conversation uuid, p_channel uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT CASE
        WHEN p_conversation IS NOT NULL THEN EXISTS (
            SELECT 1 FROM public.conversation_participants cp
              JOIN public.profiles p ON p.id = cp.user_id
             WHERE cp.conversation_id = p_conversation AND cp.left_at IS NULL AND p.is_local IS FALSE)
        ELSE EXISTS (
            SELECT 1 FROM public.channels ch
              JOIN public.servers s ON s.id = ch.server_id
             WHERE ch.id = p_channel AND coalesce(s.is_local_server, true) AND s.federation_enabled IS TRUE
               AND EXISTS (SELECT 1 FROM public.user_servers us
                             JOIN public.profiles p ON p.id = us.user_id
                            WHERE us.server_id = s.id AND us.status = 'accepted' AND p.is_local IS FALSE))
    END
$$;
REVOKE ALL ON FUNCTION public.activity_session_federates(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activity_session_federates(uuid, uuid) TO service_role;

-- Due rows, leased for 60 seconds so two backends never send one together.
CREATE OR REPLACE FUNCTION public.activity_outbox_claim(p_limit integer DEFAULT 50)
RETURNS TABLE(session_id uuid, announced boolean)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    UPDATE public.activity_session_outbox o
       SET due_at = now() + interval '60 seconds', dirty = false
     WHERE o.session_id IN (
        SELECT d.session_id FROM public.activity_session_outbox d
         WHERE d.due_at <= now()
         ORDER BY d.due_at
         LIMIT greatest(1, least(coalesce(p_limit, 50), 500))
         FOR UPDATE SKIP LOCKED)
    RETURNING o.session_id, o.announced
$$;
REVOKE ALL ON FUNCTION public.activity_outbox_claim(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activity_outbox_claim(integer) TO service_role;

-- After a send: an ended session's row goes; an active one is due again in 5 minutes, or 20 seconds
-- after this send when its players changed meanwhile.
CREATE OR REPLACE FUNCTION public.activity_outbox_sent(p_session uuid, p_ended boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF p_ended THEN
        DELETE FROM public.activity_session_outbox WHERE session_id = p_session;
        RETURN;
    END IF;
    UPDATE public.activity_session_outbox
       SET announced = true,
           sent_at = now(),
           due_at = CASE WHEN dirty THEN now() + interval '20 seconds' ELSE now() + interval '5 minutes' END
     WHERE session_id = p_session;
END;
$$;
REVOKE ALL ON FUNCTION public.activity_outbox_sent(uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activity_outbox_sent(uuid, boolean) TO service_role;

-- What a notice of a session here says, ids as profiles (username, federated_id, is_local) for the
-- backend to turn into actor ids. NULL for an unknown session.
CREATE OR REPLACE FUNCTION public.activity_session_notice(p_session uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT jsonb_build_object(
        'id', s.id,
        'context', s.context,
        'status', CASE WHEN s.status = 'active' AND s.last_active_at < now() - interval '3 minutes'
                       THEN 'ended' ELSE s.status END,
        'started_at', s.started_at,
        'ended_at', s.ended_at,
        'conversation_id', s.conversation_id,
        'channel_id', s.channel_id,
        'server_id', s.server_id,
        'app', jsonb_build_object('id', a.id, 'name', a.name, 'builtin', a.builtin, 'version', a.version,
                                  'entry_sha', a.entry_sha, 'min_players', a.min_players, 'max_players', a.max_players),
        'message', (SELECT jsonb_build_object('id', m.id, 'created_at', m.created_at, 'conversation', m.metadata ->> 'conversation')
                      FROM public.messages m WHERE m.id = s.message_id),
        'starter', (SELECT jsonb_build_object('id', p.id, 'username', p.username, 'federated_id', p.federated_id,
                                              'is_local', coalesce(p.is_local, false))
                      FROM public.profiles p WHERE p.id = s.started_by),
        'players', coalesce((SELECT jsonb_agg(jsonb_build_object('username', p.username, 'federated_id', p.federated_id,
                                                                 'is_local', coalesce(p.is_local, false)) ORDER BY m.ord)
                               FROM unnest(s.members[1:16]) WITH ORDINALITY AS m(id, ord)
                               JOIN public.profiles p ON p.id = m.id), '[]'::jsonb),
        'player_count', cardinality(s.members),
        'played', coalesce((SELECT jsonb_agg(jsonb_build_object('username', p.username, 'federated_id', p.federated_id,
                                                                'is_local', coalesce(p.is_local, false)) ORDER BY m.ord)
                              FROM unnest(s.played_by[1:16]) WITH ORDINALITY AS m(id, ord)
                              JOIN public.profiles p ON p.id = m.id), '[]'::jsonb),
        'played_count', cardinality(s.played_by),
        'conversation', CASE WHEN s.conversation_id IS NULL THEN NULL ELSE (
            SELECT jsonb_build_object(
                'type', c.type,
                'participants', coalesce((
                    SELECT jsonb_agg(jsonb_build_object('id', p.id, 'username', p.username, 'domain', p.domain,
                                                        'federated_id', p.federated_id, 'is_local', coalesce(p.is_local, false),
                                                        'inbox_url', p.inbox_url, 'shared_inbox_url', p.shared_inbox_url))
                      FROM public.conversation_participants cp JOIN public.profiles p ON p.id = cp.user_id
                     WHERE cp.conversation_id = c.id AND cp.left_at IS NULL), '[]'::jsonb))
              FROM public.conversations c WHERE c.id = s.conversation_id) END,
        'channel', CASE WHEN s.channel_id IS NULL THEN NULL ELSE (
            SELECT jsonb_build_object('name', ch.name, 'server_name', sv.name,
                                      'federates', coalesce(sv.is_local_server, true) AND sv.federation_enabled IS TRUE)
              FROM public.channels ch JOIN public.servers sv ON sv.id = ch.server_id
             WHERE ch.id = s.channel_id) END)
      FROM public.activity_sessions s
      JOIN public.activity_apps a ON a.id = s.app_id
     WHERE s.id = p_session
$$;
REVOKE ALL ON FUNCTION public.activity_session_notice(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activity_session_notice(uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- Session rows (bodies as 20261117500001_play_together.sql, plus the outbox)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.activity_session_finish(p_session uuid, p_reason text DEFAULT 'ended')
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_row public.activity_sessions;
    v_name text;
    v_ended timestamptz;
BEGIN
    SELECT * INTO v_row FROM public.activity_sessions WHERE id = p_session FOR UPDATE;
    IF NOT FOUND OR v_row.status <> 'active' THEN
        RETURN false;
    END IF;
    -- A stale session ended when it was last seen.
    v_ended := CASE WHEN v_row.last_active_at < now() - interval '3 minutes'
                    THEN v_row.last_active_at ELSE now() END;

    UPDATE public.activity_sessions
       SET status = 'ended', ended_at = v_ended, members = '{}',
           end_reason = left(coalesce(nullif(btrim(p_reason), ''), 'ended'), 40)
     WHERE id = p_session;

    IF v_row.message_id IS NOT NULL THEN
        SELECT a.name INTO v_name FROM public.activity_apps a WHERE a.id = v_row.app_id;
        UPDATE public.messages m
           SET content = jsonb_build_array(jsonb_build_object('type', 'text', 'text', 'played ' || coalesce(v_name, 'an activity'))),
               metadata = m.metadata || jsonb_build_object(
                   'type', 'activity_ended',
                   'ended_at', v_ended,
                   'duration_seconds', greatest(0, extract(epoch FROM v_ended - v_row.started_at))::int,
                   'players', to_jsonb(v_row.played_by[1:16]),
                   'player_count', cardinality(v_row.played_by))
         WHERE m.id = v_row.message_id
           AND m.is_system
           AND m.metadata ->> 'type' = 'activity_started';
    END IF;
    UPDATE public.activity_session_outbox SET due_at = now() WHERE session_id = p_session;
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.activity_session_finish(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activity_session_finish(uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.activity_session_sync(p_session uuid, p_members uuid[], p_host uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_members uuid[] := coalesce((SELECT array_agg(DISTINCT m) FROM unnest(p_members) m WHERE m IS NOT NULL), '{}');
    v_old uuid[];
BEGIN
    SELECT s.members INTO v_old FROM public.activity_sessions s
     WHERE s.id = p_session AND s.status = 'active' FOR UPDATE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    UPDATE public.activity_sessions s
       SET members = v_members[1:64],
           host_id = coalesce(p_host, s.host_id),
           played_by = (SELECT coalesce(array_agg(DISTINCT x), '{}') FROM unnest(s.played_by || v_members[1:64]) x)[1:256],
           peak_members = greatest(s.peak_members, least(cardinality(v_members), 64)),
           last_active_at = now()
     WHERE s.id = p_session;
    IF NOT (v_old @> v_members[1:64] AND v_old <@ v_members[1:64]) THEN
        UPDATE public.activity_session_outbox o
           SET dirty = true,
               due_at = least(o.due_at, greatest(now(), coalesce(o.sent_at, now()) + interval '20 seconds'))
         WHERE o.session_id = p_session;
    END IF;
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.activity_session_sync(uuid, uuid[], uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activity_session_sync(uuid, uuid[], uuid) TO service_role;

-- activity_session_admit as 20261125900001_activity_member_name_emojis.sql; the member also carries
-- federated_id, domain and is_local, from which the relay names the player's actor and instance.
CREATE OR REPLACE FUNCTION public.activity_session_admit(p_session uuid, p_profile uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_row public.activity_sessions;
    v_app public.activity_apps;
    v_refusal text;
    v_member jsonb;
BEGIN
    SELECT * INTO v_row FROM public.activity_sessions WHERE id = p_session;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('refusal', 'NOT_FOUND');
    END IF;
    IF v_row.status <> 'active' THEN
        RETURN jsonb_build_object('refusal', 'ENDED');
    END IF;
    IF v_row.last_active_at < now() - interval '3 minutes' THEN
        PERFORM public.activity_session_finish(p_session, 'idle');
        RETURN jsonb_build_object('refusal', 'ENDED');
    END IF;
    SELECT * INTO v_app FROM public.activity_apps WHERE id = v_row.app_id;
    IF NOT v_app.enabled THEN
        RETURN jsonb_build_object('refusal', 'ACTIVITY_APP_UNAVAILABLE');
    END IF;
    v_refusal := public.activity_join_refusal(p_profile, v_row.conversation_id, v_row.channel_id, false);
    IF v_refusal IS NOT NULL THEN
        RETURN jsonb_build_object('refusal', v_refusal);
    END IF;

    SELECT jsonb_build_object('id', p.id, 'username', p.username, 'display_name', p.display_name,
                              'avatar_url', p.avatar_url,
                              'federated_id', p.federated_id, 'domain', p.domain, 'is_local', coalesce(p.is_local, false),
                              'display_name_emojis', COALESCE((
                                  SELECT jsonb_agg(jsonb_build_object('name', e.value ->> 'name', 'url', e.value ->> 'url')
                                                   ORDER BY e.ord)
                                    FROM jsonb_array_elements(
                                             CASE WHEN jsonb_typeof(p.federation_metadata -> 'display_name_emojis') = 'array'
                                                  THEN p.federation_metadata -> 'display_name_emojis'
                                                  ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, ord)
                                   WHERE e.ord <= 16
                                     AND jsonb_typeof(e.value) = 'object'
                                     AND COALESCE(e.value ->> 'name', '') <> ''
                                     AND COALESCE(e.value ->> 'url', '') <> ''), '[]'::jsonb))
      INTO v_member FROM public.profiles p WHERE p.id = p_profile;

    RETURN jsonb_build_object(
        'session', public.activity_session_json(v_row),
        'member', v_member,
        'can_end', p_profile = v_row.started_by
                   OR (v_row.channel_id IS NOT NULL
                       AND public.has_permission(p_profile, v_row.server_id, 'MANAGE_MESSAGES', v_row.channel_id)));
END;
$$;
REVOKE ALL ON FUNCTION public.activity_session_admit(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activity_session_admit(uuid, uuid) TO service_role;

-- Finishes every active session the relay has not touched for 3 minutes, and every remote one
-- unheard of for 12. Returns how many.
CREATE OR REPLACE FUNCTION public.reap_activity_sessions()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_id uuid;
    v_at timestamptz;
    v_count integer := 0;
BEGIN
    FOR v_id IN
        SELECT s.id FROM public.activity_sessions s
         WHERE s.status = 'active' AND s.last_active_at < now() - interval '3 minutes'
         ORDER BY s.last_active_at
         LIMIT 500
    LOOP
        IF public.activity_session_finish(v_id, 'idle') THEN
            v_count := v_count + 1;
        END IF;
    END LOOP;
    FOR v_id, v_at IN
        SELECT r.id, r.last_heard_at FROM public.remote_activity_sessions r
         WHERE r.status = 'active' AND r.last_heard_at < now() - interval '12 minutes'
         ORDER BY r.last_heard_at
         LIMIT 500
    LOOP
        IF public.remote_activity_session_end(v_id, v_at) THEN
            v_count := v_count + 1;
        END IF;
    END LOOP;
    RETURN v_count;
END;
$$;
REVOKE ALL ON FUNCTION public.reap_activity_sessions() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reap_activity_sessions() TO service_role;

-- ---------------------------------------------------------------------------
-- Starts
-- ---------------------------------------------------------------------------

-- start_activity_session's body for p_me. p_remote: a start by a profile of another instance,
-- also limited per instance.
CREATE OR REPLACE FUNCTION public.activity_session_start(
    p_me uuid,
    p_app text,
    p_conversation uuid,
    p_channel uuid,
    p_remote boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_app public.activity_apps;
    v_kind text;
    v_refusal text;
    v_server uuid;
    v_existing public.activity_sessions;
    v_remote public.remote_activity_sessions;
    v_session public.activity_sessions;
    v_id uuid := gen_random_uuid();
    v_message uuid;
    v_domain text;
BEGIN
    SELECT * INTO v_app FROM public.activity_apps WHERE id = p_app AND enabled;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'ACTIVITY_APP_UNAVAILABLE' USING ERRCODE = 'P0002';
    END IF;

    v_refusal := public.activity_join_refusal(p_me, p_conversation, p_channel, true);
    IF v_refusal IS NOT NULL THEN
        RAISE EXCEPTION '%', v_refusal USING ERRCODE = '42501';
    END IF;
    v_kind := public.activity_context_kind(p_conversation, p_channel);
    IF NOT v_kind = ANY (v_app.contexts) THEN
        RAISE EXCEPTION 'ACTIVITY_CONTEXT_UNSUPPORTED' USING ERRCODE = '22023';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('activity:' || coalesce(p_conversation, p_channel)::text, 0));

    SELECT * INTO v_existing FROM public.activity_sessions s
     WHERE s.status = 'active'
       AND (s.conversation_id = p_conversation OR s.channel_id = p_channel);
    IF FOUND AND v_existing.last_active_at < now() - interval '3 minutes' THEN
        PERFORM public.activity_session_finish(v_existing.id, 'idle');
    ELSIF FOUND THEN
        RETURN jsonb_build_object('session', public.activity_session_json(v_existing), 'existing', true);
    END IF;

    -- A session another participant's instance hosts in this conversation.
    IF p_conversation IS NOT NULL THEN
        SELECT * INTO v_remote FROM public.remote_activity_sessions r
         WHERE r.status = 'active' AND r.conversation_id = p_conversation
           AND r.last_heard_at >= now() - interval '12 minutes'
         ORDER BY r.started_at DESC
         LIMIT 1;
        IF FOUND THEN
            RETURN jsonb_build_object('session', public.remote_activity_session_json(v_remote), 'existing', true);
        END IF;
    END IF;

    -- Serialises one account's starts across contexts, so concurrent calls cannot all pass the count.
    PERFORM pg_advisory_xact_lock(hashtextextended('activity-start:' || p_me::text, 0));
    IF (SELECT count(*) FROM public.activity_sessions s
         WHERE s.started_by = p_me AND s.started_at > now() - interval '10 minutes') >= 6 THEN
        RAISE EXCEPTION 'ACTIVITY_RATE_LIMITED' USING ERRCODE = '54000';
    END IF;
    IF p_remote THEN
        SELECT lower(p.domain) INTO v_domain FROM public.profiles p WHERE p.id = p_me;
        PERFORM pg_advisory_xact_lock(hashtextextended('activity-start-instance:' || coalesce(v_domain, ''), 0));
        IF (SELECT count(*) FROM public.activity_sessions s
              JOIN public.profiles p ON p.id = s.started_by
             WHERE lower(p.domain) = v_domain AND p.is_local IS FALSE
               AND s.started_at > now() - interval '10 minutes') >= 30 THEN
            RAISE EXCEPTION 'ACTIVITY_RATE_LIMITED' USING ERRCODE = '54000';
        END IF;
    END IF;

    IF p_channel IS NOT NULL THEN
        SELECT ch.server_id INTO v_server FROM public.channels ch WHERE ch.id = p_channel;
    END IF;

    INSERT INTO public.messages (conversation_id, channel_id, content, is_system, metadata)
    VALUES (p_conversation, p_channel,
            jsonb_build_array(jsonb_build_object('type', 'text', 'text', 'started ' || v_app.name)),
            true,
            jsonb_build_object('type', 'activity_started', 'actor_id', p_me, 'app_id', v_app.id,
                               'app_name', v_app.name, 'started_at', now(), 'session_id', v_id))
    RETURNING id INTO v_message;

    INSERT INTO public.activity_sessions (id, app_id, context, conversation_id, channel_id, server_id,
                                          started_by, host_id, message_id)
    VALUES (v_id, v_app.id, v_kind, p_conversation, p_channel, v_server, p_me, p_me, v_message)
    RETURNING * INTO v_session;

    IF public.activity_session_federates(p_conversation, p_channel) THEN
        INSERT INTO public.activity_session_outbox (session_id) VALUES (v_id) ON CONFLICT (session_id) DO NOTHING;
    END IF;

    RETURN jsonb_build_object('session', public.activity_session_json(v_session), 'existing', false);
END;
$$;
REVOKE ALL ON FUNCTION public.activity_session_start(uuid, text, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activity_session_start(uuid, text, uuid, uuid, boolean) TO service_role;

CREATE OR REPLACE FUNCTION public.start_activity_session(
    p_app text,
    p_conversation uuid DEFAULT NULL,
    p_channel uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_me uuid := public.get_current_profile_id();
BEGIN
    IF v_me IS NULL THEN
        RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '28000';
    END IF;
    RETURN public.activity_session_start(v_me, p_app, p_conversation, p_channel, false);
END;
$$;
REVOKE ALL ON FUNCTION public.start_activity_session(text, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.start_activity_session(text, uuid, uuid) TO authenticated, service_role;

-- A start in a channel here by a member of another instance. Refuses (42501) NOT_FOUND for a
-- local profile.
CREATE OR REPLACE FUNCTION public.start_activity_session_as(p_profile uuid, p_app text, p_channel uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF p_channel IS NULL OR NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_profile AND p.is_local IS FALSE) THEN
        RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = '42501';
    END IF;
    RETURN public.activity_session_start(p_profile, p_app, NULL, p_channel, true);
END;
$$;
REVOKE ALL ON FUNCTION public.start_activity_session_as(uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_activity_session_as(uuid, text, uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- Reads
-- ---------------------------------------------------------------------------

-- Remote rows read with SERVER_NOT_LOCAL as no refusal: a channel copy here holds them, and the
-- host decides the join.
CREATE OR REPLACE FUNCTION public.get_activity_sessions(p_conversation uuid DEFAULT NULL, p_channel uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_me uuid := public.get_current_profile_id();
    v_refusal text;
    v_remote_refusal text;
BEGIN
    IF v_me IS NULL THEN
        RETURN '[]'::jsonb;
    END IF;
    v_refusal := public.activity_join_refusal(v_me, p_conversation, p_channel, false);
    v_remote_refusal := nullif(v_refusal, 'SERVER_NOT_LOCAL');
    IF v_remote_refusal IS NOT NULL AND v_remote_refusal NOT IN ('NOT_IN_CALL', 'CANNOT_SEND', 'MEMBER_TIMED_OUT') THEN
        RETURN '[]'::jsonb;
    END IF;
    RETURN coalesce((
        SELECT jsonb_agg(x.session ORDER BY x.started_at)
          FROM (
            SELECT public.activity_session_json(s) || jsonb_build_object('refusal', v_refusal) AS session, s.started_at
              FROM public.activity_sessions s
             WHERE v_refusal IS DISTINCT FROM 'SERVER_NOT_LOCAL'
               AND s.status = 'active'
               AND s.last_active_at >= now() - interval '3 minutes'
               AND (s.conversation_id = p_conversation OR s.channel_id = p_channel)
            UNION ALL
            SELECT public.remote_activity_session_json(r) || jsonb_build_object('refusal', v_remote_refusal), r.started_at
              FROM public.remote_activity_sessions r
             WHERE r.status = 'active'
               AND r.last_heard_at >= now() - interval '12 minutes'
               AND (r.conversation_id = p_conversation OR r.channel_id = p_channel)) x), '[]'::jsonb);
END;
$$;
REVOKE ALL ON FUNCTION public.get_activity_sessions(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_activity_sessions(uuid, uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_activity_session(p_session uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_me uuid := public.get_current_profile_id();
    v_row public.activity_sessions;
    v_remote public.remote_activity_sessions;
    v_refusal text;
BEGIN
    IF v_me IS NULL THEN
        RETURN NULL;
    END IF;
    SELECT * INTO v_row FROM public.activity_sessions WHERE id = p_session;
    IF FOUND THEN
        v_refusal := public.activity_join_refusal(v_me, v_row.conversation_id, v_row.channel_id, false);
        IF v_refusal IS NOT NULL AND v_refusal NOT IN ('NOT_IN_CALL', 'CANNOT_SEND', 'MEMBER_TIMED_OUT') THEN
            RETURN NULL;
        END IF;
        RETURN public.activity_session_json(v_row) || jsonb_build_object('refusal', v_refusal);
    END IF;
    SELECT * INTO v_remote FROM public.remote_activity_sessions WHERE id = p_session;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    v_refusal := nullif(public.activity_join_refusal(v_me, v_remote.conversation_id, v_remote.channel_id, false), 'SERVER_NOT_LOCAL');
    IF v_refusal IS NOT NULL AND v_refusal NOT IN ('NOT_IN_CALL', 'CANNOT_SEND', 'MEMBER_TIMED_OUT') THEN
        RETURN NULL;
    END IF;
    RETURN public.remote_activity_session_json(v_remote) || jsonb_build_object('refusal', v_refusal);
END;
$$;
REVOKE ALL ON FUNCTION public.get_activity_session(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_activity_session(uuid) TO authenticated, service_role;

COMMIT;
