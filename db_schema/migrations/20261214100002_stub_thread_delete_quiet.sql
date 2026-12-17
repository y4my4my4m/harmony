-- Stub threads (federation_status 'stub', federation-backend threadStubs.ts).
--
-- trigger_queue_thread_delete_federation, as 20261110900004_history_import_quiet.sql, plus:
--   - it returns for a thread still a stub holding no message: one opened for a federated message
--     that was not stored. trigger_queue_thread_federation sends no stub, and its message was
--     relayed to no instance, so none holds the thread. A stub whose message was stored and
--     relayed holds it (message_count) and leaves its Delete as before;
--   - the job names keeps_messages: true outside a forum when the parent message row is gone, a
--     thread that went with its parent (threads_parent_message_id_fkey), whose messages stay in
--     the channel (delete_thread_messages). In a forum the post's notice is gone by the time this
--     runs ("A_threads_delete_messages" sorts first) and the messages go. federation-backend
--     sends it as the Delete's harmony:withMessages.
--
-- idx_threads_stub: the stubs, oldest first, for the federation worker's minute sweep of forum
-- posts that wait for their ChatThread (threadStubs.ts sweepUnsettledPosts). Partial: a server
-- holds few stubs at a time.
--
-- Converges by state: rerunning changes nothing.

BEGIN;

SET LOCAL lock_timeout = '3s';

CREATE OR REPLACE FUNCTION public.trigger_queue_thread_delete_federation()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_server_id uuid;
    v_forum boolean;
BEGIN
    IF public.is_history_import()
       OR (OLD.created_by IS NULL AND OLD.ap_id IS NULL AND OLD.federation_status = 'skipped')
       OR (OLD.federation_status = 'stub' AND COALESCE(OLD.message_count, 0) = 0) THEN
        RETURN NULL;
    END IF;
    SELECT s.id, c.type = 15 INTO v_server_id, v_forum
      FROM public.channels c
      JOIN public.servers s ON s.id = c.server_id
     WHERE c.id = OLD.channel_id
       AND s.is_local_server IS TRUE
       AND s.federation_enabled IS TRUE;
    IF v_server_id IS NULL THEN
        RETURN NULL;
    END IF;

    PERFORM public.queue_federation_job(
        'federate-thread',
        jsonb_build_object(
            'type', 'delete', 'thread_id', OLD.id, 'ap_id', OLD.ap_id,
            'channel_id', OLD.channel_id, 'server_id', v_server_id, 'server_is_local', true,
            'created_by', OLD.created_by,
            'keeps_messages', v_forum IS NOT TRUE
                              AND NOT EXISTS (SELECT 1 FROM public.messages m WHERE m.id = OLD.parent_message_id)
        ), 5, 5, 900
    );
    RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.trigger_queue_thread_delete_federation() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trigger_queue_thread_delete_federation() TO service_role;

CREATE INDEX IF NOT EXISTS idx_threads_stub ON public.threads (created_at) WHERE federation_status = 'stub';

COMMIT;
