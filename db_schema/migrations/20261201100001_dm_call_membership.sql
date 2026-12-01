-- Who is in a direct-message call, recorded by the database.
--
-- Membership came from Realtime presence on dm-call:<conversation>, whose key the client chooses:
-- a participant could show another participant as joined (BUGS.md L21). A row of
-- dm_call_participants is written only by these functions, as the caller's own profile:
--
--   join_dm_call(conversation, call_type, system_message_id)
--       The caller's row, created or refreshed. Refused as check_dm_call (20261123500007): 42501
--       without a profile, P0002 for a conversation the caller is not an active participant of,
--       P0001 DM_UNDELIVERABLE for a direct conversation blocked between its two accounts; 22023
--       for a call type other than voice or video. One account_signals_per_minute take
--       (20261124100001). system_message_id is kept when it names a call_started system message of
--       the conversation, else the one an earlier member's row holds; is_caller is true when that
--       message's actor_id is the caller.
--   heartbeat_dm_call(conversation) -> boolean
--       Stamps last_seen_at with the database clock; clients call it every 20 s. false: the caller
--       holds no row, or no longer may (not an active participant, or blocked), and its row is
--       deleted (reason removed).
--   leave_dm_call(conversation) -> boolean
--       Deletes the caller's row; true when there was one. Asks no participation: a member who left
--       the conversation still withdraws its own row.
--   sweep_stale_dm_call_participants() -> integer
--       pg_cron every 20 s, falling back to every minute where pg_cron takes no seconds schedule
--       (before 1.5). Deletes rows of members no longer admitted (reason removed), then rows unseen
--       for 60 s (reason timeout). Internal.
--
-- Rows are readable by the conversation's active participants (is_conversation_participant).
-- Clients hold SELECT only.
--
-- Every change is broadcast by the database on dm-call:<conversation>, event call-membership:
--
--   {type: 'joined' | 'updated' | 'left', conversationId, profileId, callType, isCaller,
--    systemMessageId?, joinedAt, reason?}
--
--   joined   INSERT.
--   updated  UPDATE of call_type, system_message_id or is_caller. A heartbeat sends nothing.
--   left     DELETE, a cascade from the conversation or the profile included. reason is the
--            transaction-local harmony.dm_call_left_reason the deleting function set (removed,
--            timeout), else left.
--   joinedAt ISO 8601 timestamp; realtime.send adds id.
--
-- Presence on dm-call:<conversation> stays allowed (can_track_on_topic, 20261124100001): apps
-- before 1.9.9 read membership from it, and 1.9.9 clients track it for them without reading it.
--
-- Converges by state: rerunning changes nothing.

BEGIN;

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- Table
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.dm_call_participants (
    conversation_id   uuid NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
    profile_id        uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    call_type         text NOT NULL DEFAULT 'voice',
    is_caller         boolean NOT NULL DEFAULT false,
    system_message_id uuid,
    joined_at         timestamptz NOT NULL DEFAULT now(),
    last_seen_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (conversation_id, profile_id),
    CONSTRAINT dm_call_participants_call_type_check CHECK (call_type IN ('voice', 'video'))
);

CREATE INDEX IF NOT EXISTS idx_dm_call_participants_last_seen ON public.dm_call_participants (last_seen_at);
CREATE INDEX IF NOT EXISTS idx_dm_call_participants_profile ON public.dm_call_participants (profile_id);

COMMENT ON TABLE public.dm_call_participants IS
'Members of a direct-message call; written by join_dm_call, heartbeat_dm_call, leave_dm_call and sweep_stale_dm_call_participants only.';

ALTER TABLE public.dm_call_participants ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.dm_call_participants FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.dm_call_participants TO authenticated;
GRANT ALL ON public.dm_call_participants TO service_role;

DROP POLICY IF EXISTS dm_call_participants_select_participant ON public.dm_call_participants;
CREATE POLICY dm_call_participants_select_participant ON public.dm_call_participants
    FOR SELECT TO authenticated
    USING (public.is_conversation_participant(conversation_id, (SELECT public.get_current_profile_id())));

DROP POLICY IF EXISTS dm_call_participants_service_role ON public.dm_call_participants;
CREATE POLICY dm_call_participants_service_role ON public.dm_call_participants
    TO service_role USING (true) WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- Broadcast
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.dm_call_participant_announce()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    r public.dm_call_participants;
BEGIN
    IF TG_OP = 'DELETE' THEN
        r := OLD;
    ELSE
        r := NEW;
    END IF;
    -- A failed announcement never blocks the write.
    BEGIN
        PERFORM realtime.send(
            jsonb_strip_nulls(jsonb_build_object(
                'type', CASE TG_OP WHEN 'INSERT' THEN 'joined' WHEN 'UPDATE' THEN 'updated' ELSE 'left' END,
                'conversationId', r.conversation_id,
                'profileId', r.profile_id,
                'callType', r.call_type,
                'isCaller', r.is_caller,
                'systemMessageId', r.system_message_id,
                'joinedAt', r.joined_at,
                'reason', CASE WHEN TG_OP = 'DELETE'
                               THEN COALESCE(NULLIF(current_setting('harmony.dm_call_left_reason', true), ''), 'left')
                          END)),
            'call-membership',
            'dm-call:' || r.conversation_id::text,
            true
        );
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'dm_call_participant_announce: %', SQLERRM;
    END;
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.dm_call_participant_announce() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS z_dm_call_participants_joined_left ON public.dm_call_participants;
CREATE TRIGGER z_dm_call_participants_joined_left
    AFTER INSERT OR DELETE ON public.dm_call_participants
    FOR EACH ROW EXECUTE FUNCTION public.dm_call_participant_announce();

DROP TRIGGER IF EXISTS z_dm_call_participants_updated ON public.dm_call_participants;
CREATE TRIGGER z_dm_call_participants_updated
    AFTER UPDATE OF call_type, system_message_id, is_caller ON public.dm_call_participants
    FOR EACH ROW
    WHEN (OLD.call_type IS DISTINCT FROM NEW.call_type
          OR OLD.system_message_id IS DISTINCT FROM NEW.system_message_id
          OR OLD.is_caller IS DISTINCT FROM NEW.is_caller)
    EXECUTE FUNCTION public.dm_call_participant_announce();

-- ---------------------------------------------------------------------------
-- Client functions
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.join_dm_call(
    p_conversation_id uuid,
    p_call_type text DEFAULT 'voice',
    p_system_message_id uuid DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_me      uuid := public.get_current_profile_id();
    v_message uuid;
    v_actor   text;
BEGIN
    IF v_me IS NULL THEN
        RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
    END IF;
    IF p_call_type IS NULL OR p_call_type NOT IN ('voice', 'video') THEN
        RAISE EXCEPTION 'call type is voice or video' USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (
            SELECT 1 FROM public.conversation_participants cp
             WHERE cp.conversation_id = p_conversation_id
               AND cp.user_id = v_me
               AND cp.left_at IS NULL) THEN
        RAISE EXCEPTION 'Conversation not found' USING ERRCODE = 'P0002';
    END IF;
    IF public.dm_conversation_blocked(p_conversation_id, v_me) THEN
        RAISE EXCEPTION 'DM_UNDELIVERABLE'
            USING ERRCODE = 'P0001', HINT = 'This message could not be delivered.';
    END IF;
    PERFORM public.antispam_take(v_me, 'signal', 'account_signals_per_minute', 60);

    SELECT m.id, m.metadata ->> 'actor_id' INTO v_message, v_actor
      FROM public.messages m
     WHERE m.id = p_system_message_id
       AND m.conversation_id = p_conversation_id
       AND m.is_system IS TRUE
       AND m.metadata ->> 'type' = 'call_started';
    IF v_message IS NULL THEN
        SELECT m.id, m.metadata ->> 'actor_id' INTO v_message, v_actor
          FROM public.dm_call_participants d
          JOIN public.messages m ON m.id = d.system_message_id
         WHERE d.conversation_id = p_conversation_id
           AND m.conversation_id = p_conversation_id
           AND m.is_system IS TRUE
           AND m.metadata ->> 'type' = 'call_started'
         ORDER BY d.joined_at
         LIMIT 1;
    END IF;

    INSERT INTO public.dm_call_participants AS d
           (conversation_id, profile_id, call_type, is_caller, system_message_id)
    VALUES (p_conversation_id, v_me, p_call_type, COALESCE(v_actor = v_me::text, false), v_message)
    ON CONFLICT (conversation_id, profile_id) DO UPDATE
       SET last_seen_at      = now(),
           call_type         = EXCLUDED.call_type,
           system_message_id = COALESCE(EXCLUDED.system_message_id, d.system_message_id),
           is_caller         = CASE WHEN EXCLUDED.system_message_id IS NULL THEN d.is_caller
                                    ELSE EXCLUDED.is_caller END;
END;
$$;

CREATE OR REPLACE FUNCTION public.heartbeat_dm_call(p_conversation_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_me uuid := public.get_current_profile_id();
BEGIN
    IF v_me IS NULL THEN
        RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (
            SELECT 1 FROM public.conversation_participants cp
             WHERE cp.conversation_id = p_conversation_id
               AND cp.user_id = v_me
               AND cp.left_at IS NULL)
       OR public.dm_conversation_blocked(p_conversation_id, v_me) THEN
        PERFORM set_config('harmony.dm_call_left_reason', 'removed', true);
        DELETE FROM public.dm_call_participants
         WHERE conversation_id = p_conversation_id AND profile_id = v_me;
        PERFORM set_config('harmony.dm_call_left_reason', '', true);
        RETURN false;
    END IF;
    UPDATE public.dm_call_participants
       SET last_seen_at = now()
     WHERE conversation_id = p_conversation_id AND profile_id = v_me;
    RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.leave_dm_call(p_conversation_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_me uuid := public.get_current_profile_id();
BEGIN
    IF v_me IS NULL THEN
        RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
    END IF;
    DELETE FROM public.dm_call_participants
     WHERE conversation_id = p_conversation_id AND profile_id = v_me;
    RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.join_dm_call(uuid, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.join_dm_call(uuid, text, uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.heartbeat_dm_call(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.heartbeat_dm_call(uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.leave_dm_call(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.leave_dm_call(uuid) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Sweep
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.sweep_stale_dm_call_participants()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_removed integer;
    v_stale   integer;
BEGIN
    -- Role GUC, not current_user: SECURITY DEFINER changes only the latter.
    IF current_setting('role', true) IN ('anon', 'authenticated') THEN
        RAISE EXCEPTION 'sweep_stale_dm_call_participants is internal' USING ERRCODE = '42501';
    END IF;

    PERFORM set_config('harmony.dm_call_left_reason', 'removed', true);
    DELETE FROM public.dm_call_participants d
     WHERE NOT EXISTS (
               SELECT 1 FROM public.conversation_participants cp
                WHERE cp.conversation_id = d.conversation_id
                  AND cp.user_id = d.profile_id
                  AND cp.left_at IS NULL)
        OR public.dm_conversation_blocked(d.conversation_id, d.profile_id);
    GET DIAGNOSTICS v_removed = ROW_COUNT;

    PERFORM set_config('harmony.dm_call_left_reason', 'timeout', true);
    DELETE FROM public.dm_call_participants d
     WHERE d.last_seen_at < now() - interval '60 seconds';
    GET DIAGNOSTICS v_stale = ROW_COUNT;
    PERFORM set_config('harmony.dm_call_left_reason', '', true);

    RETURN v_removed + v_stale;
END;
$$;

DO $$
DECLARE
    grantee text;
BEGIN
    REVOKE ALL ON FUNCTION public.sweep_stale_dm_call_participants() FROM PUBLIC, anon, authenticated;
    FOREACH grantee IN ARRAY ARRAY['postgres', 'supabase_admin', 'service_role'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = grantee) THEN
            EXECUTE format('GRANT EXECUTE ON FUNCTION public.sweep_stale_dm_call_participants() TO %I', grantee);
        END IF;
    END LOOP;
END;
$$;

-- Prod definers have mixed owners, postgres and supabase_admin. A definer runs as its owner, and a
-- non-superuser owner has no EXECUTE on a helper with PUBLIC revoked.
DO $$
DECLARE
    r record;
BEGIN
    FOR r IN
        SELECT DISTINCT h.helper, pg_get_userbyid(p.proowner) AS owner
          FROM (VALUES
                  ('dm_conversation_blocked(uuid, uuid)',
                   ARRAY['join_dm_call', 'heartbeat_dm_call', 'sweep_stale_dm_call_participants']),
                  ('antispam_take(uuid, text, text, integer)', ARRAY['join_dm_call'])
               ) AS h(helper, callers)
          JOIN pg_proc p ON p.proname = ANY (h.callers) AND p.pronamespace = 'public'::regnamespace
    LOOP
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO %I', r.helper, r.owner);
    END LOOP;
END
$$;

-- The outer $do$ tag keeps the inner command strings intact. Schedules of seconds need pg_cron 1.5.
DO $do$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
        BEGIN PERFORM cron.unschedule('dm-call-participant-sweep'); EXCEPTION WHEN OTHERS THEN NULL; END;
        BEGIN
            PERFORM cron.schedule('dm-call-participant-sweep', '20 seconds', 'SELECT public.sweep_stale_dm_call_participants()');
        EXCEPTION WHEN OTHERS THEN
            PERFORM cron.schedule('dm-call-participant-sweep', '* * * * *', 'SELECT public.sweep_stale_dm_call_participants()');
        END;
        RAISE NOTICE 'dm-call-participant-sweep scheduled';
    ELSE
        RAISE NOTICE 'pg_cron not available: sweep_stale_dm_call_participants is not scheduled';
    END IF;
END
$do$;

COMMIT;

NOTIFY pgrst, 'reload schema';
