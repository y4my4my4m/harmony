-- An @mention in a thread reply adds the mentioned account to the thread, as on Discord. The
-- channel sidebar lists the threads an account has joined (client rule, src/utils/threadSidebar.ts),
-- so a mention is what puts a thread there for someone who has not posted in it.
--
--   thread_message_handler()   redefined from 20261110900004_history_import_quiet.sql with one
--                              addition: each account named by a mention part of the reply joins
--                              the thread (thread_members), when it can view the channel and holds
--                              no unexpired block on the author. An account that left is added
--                              again. Role, @everyone and @here mentions add no one. Nothing is
--                              added for a system or deleted reply, nor under the history-import
--                              flag. At most 50 accounts per reply.
--   thread_member_joined()     redefined from 20261110300001_thread_departures.sql: a local
--                              account's new membership is sent to its own sessions as
--                              user_event on user:<profile id>,
--                              {type: 'thread:joined', thread_id, channel_id}. Not under the
--                              history-import flag.
--
-- The trigger fires on INSERT only: an edit that adds a mention adds no one.
--
-- One thread row write per reply. Every UPDATE of a thread row is broadcast to the whole server
-- (broadcast_thread_change, server-structure:<server>), and Realtime counts one event per
-- subscriber. A reply wrote the row twice, and once more per membership it created. The handler
-- now sets harmony.thread_reply to the thread id (transaction-local) while it inserts members:
-- thread_member_joined leaves their recount to the handler, which writes message_count, the last
-- message and member_count in one UPDATE. A join outside a reply recounts as before.
--
-- Derived from harmony#203 (Rudhra Raveendran).
--
-- Converges by state: rerunning changes nothing.

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.thread_message_handler()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_uid uuid;
    v_domain text;
BEGIN
    IF NEW.thread_id IS NOT NULL THEN
        -- thread_member_joined leaves the recount of these memberships to the UPDATE below.
        PERFORM set_config('harmony.thread_reply', NEW.thread_id::text, true);
        -- A bot author has no profile to enrol.
        IF NEW.user_id IS NOT NULL THEN
            INSERT INTO public.thread_members (thread_id, user_id)
            VALUES (NEW.thread_id, NEW.user_id)
            ON CONFLICT (thread_id, user_id) DO NOTHING;
        END IF;
        IF NEW.is_system IS NOT TRUE AND NEW.is_deleted IS NOT TRUE
           AND NOT public.is_history_import()
           AND jsonb_typeof(NEW.content) = 'array'
           AND NEW.content @> '[{"type": "mention"}]'::jsonb THEN
            SELECT trim(both '"' from config_value::text) INTO v_domain
              FROM public.instance_config WHERE config_key = 'domain' LIMIT 1;
            FOR v_uid IN
                SELECT m.user_id
                  FROM (SELECT DISTINCT public.resolve_mention_profile_id(part, NEW.user_id, v_domain) AS user_id
                          FROM jsonb_array_elements(NEW.content) AS part
                         WHERE part->>'type' = 'mention') m
                 WHERE m.user_id IS NOT NULL
                   AND NOT EXISTS (SELECT 1 FROM public.thread_members tm
                                    WHERE tm.thread_id = NEW.thread_id AND tm.user_id = m.user_id)
                 LIMIT 50
            LOOP
                IF public.can_view_channel(v_uid, NEW.channel_id)
                   AND NOT EXISTS (SELECT 1 FROM public.user_blocks b
                                    WHERE b.blocker_id = v_uid AND b.blocked_user_id = NEW.user_id
                                      AND (b.expires_at IS NULL OR b.expires_at > now())) THEN
                    INSERT INTO public.thread_members (thread_id, user_id)
                    VALUES (NEW.thread_id, v_uid)
                    ON CONFLICT (thread_id, user_id) DO NOTHING;
                END IF;
            END LOOP;
        END IF;
        PERFORM set_config('harmony.thread_reply', '', true);
        IF public.is_history_import() THEN
            UPDATE public.threads t
            SET message_count = message_count + 1,
                last_message_at = COALESCE(last_message_at, NEW.created_at),
                member_count = (SELECT COUNT(*) FROM public.thread_members tm WHERE tm.thread_id = t.id)
            WHERE t.id = NEW.thread_id;
        ELSE
            UPDATE public.threads t
            SET
                message_count = message_count + 1,
                last_message_id = NEW.id,
                last_message_at = NEW.created_at,
                updated_at = NOW(),
                archived = CASE WHEN locked THEN archived ELSE false END,
                archived_at = CASE WHEN locked THEN archived_at ELSE NULL END,
                member_count = (SELECT COUNT(*) FROM public.thread_members tm WHERE tm.thread_id = t.id)
            WHERE t.id = NEW.thread_id;
        END IF;
    END IF;
    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.thread_member_joined()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_channel_id uuid;
BEGIN
    DELETE FROM public.thread_departures WHERE thread_id = NEW.thread_id AND user_id = NEW.user_id;
    -- A membership made by a reply is counted by thread_message_handler, in its one row write.
    IF current_setting('harmony.thread_reply', true) IS DISTINCT FROM NEW.thread_id::text THEN
        UPDATE public.threads
           SET member_count = (SELECT count(*) FROM public.thread_members m WHERE m.thread_id = NEW.thread_id)
         WHERE id = NEW.thread_id
        RETURNING channel_id INTO v_channel_id;
    ELSE
        SELECT t.channel_id INTO v_channel_id FROM public.threads t WHERE t.id = NEW.thread_id;
    END IF;

    IF NOT public.is_history_import()
       AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = NEW.user_id AND p.is_local IS TRUE) THEN
        BEGIN
            PERFORM realtime.send(
                jsonb_build_object('type', 'thread:joined', 'thread_id', NEW.thread_id, 'channel_id', v_channel_id),
                'user_event', 'user:' || NEW.user_id::text, true);
        EXCEPTION WHEN OTHERS THEN
            RAISE WARNING 'thread_member_joined broadcast failed for %: %', NEW.user_id, SQLERRM;
        END;
    END IF;
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.thread_member_joined() FROM PUBLIC, anon, authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
