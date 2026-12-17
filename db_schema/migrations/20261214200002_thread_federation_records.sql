-- Records the federation worker reads for threads of servers hosted here (federation-backend
-- activitypub/threadStubs.ts, queue/handlers/threadHandler.ts).
--
-- held_chat_thread_creates(thread ap id)
--   The Creates of a ChatThread stored in ap_activities, whoever signed them: a forum hosted here
--   opens a post with a message, and the post's ChatThread waits there for it under its creator,
--   who need not be that message's author (threadStubs.ts heldThreadCreate). The newest 20.
--   idx_ap_activities_chat_thread_create, partial on such Creates, holds one entry per Create;
--   the function repeats its predicate, which a PostgREST filter cannot state. Service role.
--
-- federation_deleted_thread_messages
--   One row per deleted thread of a federated server hosted here whose messages go with it
--   (delete_thread_messages): {id, ap_id} of each message not already deleted. Written by
--   "A_threads_capture_deleted_messages", which fires before "A_threads_delete_messages" (AFTER
--   triggers of one event fire in name order) and skips what trigger_queue_thread_delete_federation
--   skips. The thread's Delete job sends the Group's Delete of each message to the member
--   instances before 1.9.10, which keep a deleted thread's messages in the channel, then removes
--   the row; it removes rows a day old. Service role only.
--
-- Converges by state.

BEGIN;

SET LOCAL lock_timeout = '3s';

CREATE INDEX IF NOT EXISTS idx_ap_activities_chat_thread_create
    ON public.ap_activities (((activity_data -> 'object') ->> 'id'))
    WHERE ap_type = 'Create' AND ((activity_data -> 'object') ->> 'type') = 'ChatThread';

CREATE OR REPLACE FUNCTION public.held_chat_thread_creates(p_thread_ap_id text)
RETURNS TABLE (actor_ap_id text, activity_data jsonb, created_at timestamptz)
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT a.actor_ap_id, a.activity_data, a.created_at
      FROM public.ap_activities a
     WHERE a.ap_type = 'Create'
       AND ((a.activity_data -> 'object') ->> 'type') = 'ChatThread'
       AND ((a.activity_data -> 'object') ->> 'id') = p_thread_ap_id
     ORDER BY a.created_at DESC
     LIMIT 20;
$$;

COMMENT ON FUNCTION public.held_chat_thread_creates(text) IS
    'Stored Creates of the ChatThread with this id, newest first (federation-backend, service role).';
REVOKE ALL ON FUNCTION public.held_chat_thread_creates(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.held_chat_thread_creates(text) TO service_role;

CREATE TABLE IF NOT EXISTS public.federation_deleted_thread_messages (
    thread_id uuid PRIMARY KEY,
    messages jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.federation_deleted_thread_messages ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.federation_deleted_thread_messages FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, DELETE ON public.federation_deleted_thread_messages TO service_role;

COMMENT ON TABLE public.federation_deleted_thread_messages IS
    'Messages a deleted thread of a federated server hosted here took with it, until its Delete job tells member instances before 1.9.10.';

CREATE OR REPLACE FUNCTION public.capture_deleted_thread_messages()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_forum boolean;
    v_messages jsonb;
BEGIN
    IF public.is_history_import()
       OR (OLD.created_by IS NULL AND OLD.ap_id IS NULL AND OLD.federation_status = 'skipped')
       OR (OLD.federation_status = 'stub' AND COALESCE(OLD.message_count, 0) = 0) THEN
        RETURN NULL;
    END IF;
    SELECT c.type = 15 INTO v_forum
      FROM public.channels c
      JOIN public.servers s ON s.id = c.server_id
     WHERE c.id = OLD.channel_id
       AND s.is_local_server IS TRUE
       AND s.federation_enabled IS TRUE;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    -- As delete_thread_messages: outside a forum, a thread gone with its parent leaves its messages.
    IF v_forum IS NOT TRUE
       AND NOT EXISTS (SELECT 1 FROM public.messages m WHERE m.id = OLD.parent_message_id) THEN
        RETURN NULL;
    END IF;

    SELECT jsonb_agg(jsonb_build_object('id', m.id, 'ap_id', m.metadata ->> 'ap_id') ORDER BY m.created_at)
      INTO v_messages
      FROM public.messages m
     WHERE m.thread_id = OLD.id
       AND m.is_system IS NOT TRUE
       AND m.is_deleted IS NOT TRUE;
    IF v_messages IS NULL THEN
        RETURN NULL;
    END IF;

    INSERT INTO public.federation_deleted_thread_messages (thread_id, messages)
    VALUES (OLD.id, v_messages)
    ON CONFLICT (thread_id) DO UPDATE SET messages = EXCLUDED.messages, created_at = now();
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.capture_deleted_thread_messages() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER "A_threads_capture_deleted_messages"
    AFTER DELETE ON public.threads
    FOR EACH ROW EXECUTE FUNCTION public.capture_deleted_thread_messages();

COMMIT;

-- The policy, in a transaction of its own, created when absent: a policy statement locks
-- supautils' auth, realtime and storage tables to COMMIT (20261203100001).
BEGIN;

SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.federation_deleted_thread_messages'::regclass
                                              AND polname = 'federation_deleted_thread_messages_service_role') THEN
        CREATE POLICY federation_deleted_thread_messages_service_role ON public.federation_deleted_thread_messages
            AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END;
$$;

COMMIT;
