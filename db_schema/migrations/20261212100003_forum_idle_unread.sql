-- Idle threads, and unread state for forums.
--
-- threads.auto_archived (20261203100002) says the idle sweep closed the thread. A forum lists such a
-- post with its open ones (list_forum_posts); only a person's close or lock puts a post under
-- Closed.
--
-- auto_archive_threads()
--   Closes an unlocked thread idle for auto_archive_duration minutes and sets auto_archived. Idle
--   counts from the later of the last message and the last state change (state_changed_at: a
--   reopen, rename, lock, pin or tag change), so a reopened thread gets a full window whoever
--   reopened it. A forum's pinned post is never closed (pinned holds only in a forum). A thread
--   without a message is not closed, as before.
--   One sweep for the instance at most every 60 seconds: a call within 60 seconds of the last
--   sweep (thread_idle_sweep.ran_at), or during one (advisory lock), returns at once. pg_cron
--   runs it every minute where installed (job thread-idle-sweep). A client before 1.9.10 calls it
--   on opening a server and logs a refusal only; authenticated keeps EXECUTE, so an instance
--   without pg_cron still sweeps, anon has none. The sweep reads idx_threads_idle, the open
--   threads, not every thread: one more index entry per reply to an open thread, whose row a
--   reply already rewrites outside HOT (last_message_at).
--
-- track_thread_idle_close()  (b_threads_idle_close_insert, b_threads_idle_close_update)
--   Keeps auto_archived on every other write of the archive state:
--     a client's close, or its close of an idle-closed thread (archived_at moves)   false
--     a reopen, a lock                                                              false
--     a writer that is not a client and sets the column                             as set
--     a close by such a writer that does not set it: under the history-import
--       flag, or when the idle window had passed                                    true
--     any other close by such a writer                                              false
--   A close relayed by federation or a bridge carries no cause. When the thread was already idle
--   the sweep of another instance, or Discord's own, is what closed it. An imported thread comes
--   archived as Discord shows it, where an archived post stays in the forum's list.
--   The triggers sort after a_threads_client_write_guard, which refuses a client's own value.
--
-- handle_new_forum_post_unread()  (trigger_new_forum_post_unread, AFTER INSERT ON threads;
--                                   trigger_settled_forum_post_unread, AFTER UPDATE ON threads)
--   A new post in a forum counts toward the forum's unread state as a top-level message counts
--   toward a text channel's: message_heads.message_seq + 1, last_message_id the post's notice, the
--   author advanced past it, and unread:change to the members whose count goes from 0 to 1.
--   A stub (federation_status 'stub', a post a federated message opened before its ChatThread)
--   counts when it leaves 'stub' holding a message: a post refused with its first message, or
--   dropped before it settles, counts nothing.
--   mark_channel_as_read and get_unread_counts read a forum as any channel. Replies in a post do
--   not count toward the forum, as thread replies do not count toward a text channel
--   (20261011100001); a post's own unread state is thread_read_state (20261203100002).
--   The message insert path is unchanged: trigger_new_message_unread still skips thread replies
--   and system rows. The cost is on the thread insert: one channels row read for any thread, and
--   for a forum post the statements handle_new_message_unread runs for a message.
--   Not under the history-import flag.
--
-- Converges by state: rerunning changes nothing.

BEGIN;

SET LOCAL lock_timeout = '3s';

-- ---------------------------------------------------------------------------
-- Idle close
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.track_thread_idle_close()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    -- As guard_thread_client_write: a statement of a client role, not one inside a trigger.
    v_client boolean := current_user IN ('authenticated', 'anon') AND pg_trigger_depth() = 1;
    v_closing boolean := NEW.archived IS TRUE AND (TG_OP = 'INSERT' OR OLD.archived IS NOT TRUE);
BEGIN
    IF v_client THEN
        IF TG_OP = 'INSERT' OR v_closing OR NEW.archived_at IS DISTINCT FROM OLD.archived_at THEN
            NEW.auto_archived := false;
        END IF;
    ELSIF TG_OP = 'UPDATE' AND NEW.auto_archived IS DISTINCT FROM OLD.auto_archived THEN
        NULL;
    ELSIF v_closing THEN
        -- Read inline: the trigger runs as the writer, who cannot execute is_history_import(). The
        -- setting is NULL in a session that never set it.
        NEW.auto_archived := (TG_OP = 'INSERT' AND NEW.auto_archived IS TRUE)
            OR current_setting('harmony.history_import', true) IS NOT DISTINCT FROM 'true'
            OR (NEW.last_message_at IS NOT NULL
                AND GREATEST(NEW.last_message_at, CASE WHEN TG_OP = 'UPDATE' THEN OLD.state_changed_at END)
                    <= now() - make_interval(mins => COALESCE(NEW.auto_archive_duration, 1440)));
    ELSIF TG_OP = 'UPDATE' AND NEW.archived_at IS DISTINCT FROM OLD.archived_at THEN
        NEW.auto_archived := false;
    END IF;

    IF NEW.archived IS NOT TRUE OR NEW.locked IS TRUE THEN
        NEW.auto_archived := false;
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.track_thread_idle_close() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER b_threads_idle_close_insert
    BEFORE INSERT ON public.threads
    FOR EACH ROW EXECUTE FUNCTION public.track_thread_idle_close();

-- A reply writes neither column of the WHEN list unless it reopens the thread.
CREATE OR REPLACE TRIGGER b_threads_idle_close_update
    BEFORE UPDATE ON public.threads
    FOR EACH ROW
    WHEN (OLD.archived IS DISTINCT FROM NEW.archived
          OR OLD.archived_at IS DISTINCT FROM NEW.archived_at
          OR OLD.locked IS DISTINCT FROM NEW.locked
          OR OLD.auto_archived IS DISTINCT FROM NEW.auto_archived)
    EXECUTE FUNCTION public.track_thread_idle_close();

CREATE TABLE IF NOT EXISTS public.thread_idle_sweep (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    ran_at timestamptz NOT NULL
);

COMMENT ON TABLE public.thread_idle_sweep IS
    'When auto_archive_threads last swept the instance. One row.';

ALTER TABLE public.thread_idle_sweep ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.thread_idle_sweep FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.thread_idle_sweep TO service_role;

CREATE INDEX IF NOT EXISTS idx_threads_idle
    ON public.threads (last_message_at)
    WHERE NOT archived AND NOT locked AND NOT pinned AND last_message_at IS NOT NULL;

CREATE OR REPLACE FUNCTION public.auto_archive_threads()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NOT pg_try_advisory_xact_lock(hashtextextended('auto_archive_threads', 0))
       OR EXISTS (SELECT 1 FROM public.thread_idle_sweep s
                   WHERE s.ran_at > clock_timestamp() - interval '60 seconds') THEN
        RETURN;
    END IF;
    INSERT INTO public.thread_idle_sweep (id, ran_at) VALUES (true, clock_timestamp())
    ON CONFLICT (id) DO UPDATE SET ran_at = EXCLUDED.ran_at;

    UPDATE public.threads t
       SET archived = true, archived_at = now(), auto_archived = true
     WHERE NOT t.archived
       AND NOT t.locked
       AND NOT t.pinned
       AND t.last_message_at IS NOT NULL
       AND GREATEST(t.last_message_at, t.state_changed_at)
           < now() - make_interval(mins => COALESCE(t.auto_archive_duration, 1440));
END;
$$;

REVOKE ALL ON FUNCTION public.auto_archive_threads() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.auto_archive_threads() TO authenticated, service_role;

DO $do$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
        BEGIN PERFORM cron.unschedule('thread-idle-sweep'); EXCEPTION WHEN OTHERS THEN NULL; END;
        PERFORM cron.schedule('thread-idle-sweep', '* * * * *', 'SELECT public.auto_archive_threads()');
        RAISE NOTICE 'thread-idle-sweep scheduled';
    ELSE
        RAISE NOTICE 'pg_cron not available: auto_archive_threads runs when clients call it';
    END IF;
END
$do$;

-- ---------------------------------------------------------------------------
-- A forum's unread state
-- ---------------------------------------------------------------------------

-- As handle_new_message_unread (20261110900004), for the thread row of a forum's new post: the
-- author is created_by, the head's last message the post's notice.
CREATE OR REPLACE FUNCTION public.handle_new_forum_post_unread()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_server   uuid;
    v_category uuid;
    v_created  timestamptz;
    v_type     smallint;
    v_prev     bigint;
    v_seq      bigint;
    v_origin   timestamptz;
BEGIN
    IF TG_OP = 'INSERT' AND NEW.federation_status = 'stub' THEN
        RETURN NEW;
    END IF;
    SELECT c.server_id, c.category, c.created_at, c.type INTO v_server, v_category, v_created, v_type
      FROM public.channels c WHERE c.id = NEW.channel_id;
    IF v_server IS NULL OR v_type IS DISTINCT FROM 15 OR public.is_history_import() THEN
        RETURN NEW;
    END IF;

    SELECT h.message_seq, h.origin_at INTO v_prev, v_origin
      FROM public.message_heads h WHERE h.channel_id = NEW.channel_id
       FOR UPDATE;
    IF FOUND THEN
        UPDATE public.message_heads
           SET message_seq = v_prev + 1, last_message_id = NEW.parent_message_id, last_message_at = NEW.created_at
         WHERE channel_id = NEW.channel_id;
    ELSE
        INSERT INTO public.message_heads AS h (channel_id, message_seq, last_message_id, last_message_at, origin_at)
        VALUES (NEW.channel_id, 1, NEW.parent_message_id, NEW.created_at, v_created)
        ON CONFLICT (channel_id) WHERE channel_id IS NOT NULL DO UPDATE
           SET message_seq = h.message_seq + 1,
               last_message_id = EXCLUDED.last_message_id,
               last_message_at = EXCLUDED.last_message_at
        RETURNING h.message_seq - 1, h.origin_at INTO v_prev, v_origin;
    END IF;
    v_seq := v_prev + 1;

    -- Mutes that lapsed by muted_until end at v_prev: nothing was posted since.
    UPDATE public.unread_counts u
       SET read_seq = CASE WHEN u.muted_at_seq - u.read_seq - u.skipped = 0 THEN v_prev ELSE u.read_seq END,
           skipped = CASE WHEN u.muted_at_seq - u.read_seq - u.skipped = 0 THEN 0
                          ELSE u.skipped + v_prev - u.muted_at_seq END,
           muted_at_seq = NULL
      FROM (SELECT nc.user_id FROM public.notification_channels nc
             WHERE nc.channel_id = NEW.channel_id
               AND nc.muted = true AND nc.muted_until IS NOT NULL AND nc.muted_until <= now()
            UNION
            SELECT nc.user_id FROM public.notification_channels nc
             WHERE nc.category_id = v_category
               AND nc.muted = true AND nc.muted_until IS NOT NULL AND nc.muted_until <= now()) l
     WHERE u.user_id = l.user_id AND u.channel_id = NEW.channel_id
       AND u.muted_at_seq IS NOT NULL
       AND NOT public.channel_mute_active(l.user_id, NEW.channel_id);

    IF NEW.created_by IS NOT NULL THEN
        INSERT INTO public.unread_counts AS u (user_id, server_id, channel_id, read_seq, skipped)
        VALUES (NEW.created_by, v_server, NEW.channel_id,
                CASE WHEN v_prev = 0 THEN v_seq ELSE 0 END,
                CASE WHEN v_prev = 0 THEN 0 ELSE 1 END)
        ON CONFLICT (user_id, channel_id) WHERE channel_id IS NOT NULL DO UPDATE SET
            read_seq = CASE WHEN u.muted_at_seq IS NULL AND u.read_seq + u.skipped = v_prev
                            THEN v_seq ELSE u.read_seq END,
            skipped = CASE WHEN u.muted_at_seq IS NOT NULL THEN u.skipped
                           WHEN u.read_seq + u.skipped = v_prev THEN 0
                           ELSE u.skipped + 1 END;
    END IF;

    -- Members whose count goes from 0 to 1.
    BEGIN
        IF v_prev = 0 THEN
            PERFORM realtime.send(
                public.unread_change_payload('upsert', t.id, t.user_id, v_server, NEW.channel_id, NULL,
                                             1, t.unread_mentions, t.last_read_message_id,
                                             COALESCE(t.last_read_at, GREATEST(t.member_since, v_origin))),
                'user_event', 'user:' || t.user_id::text, true)
              FROM (
                  SELECT us.user_id, us.created_at AS member_since, u.id, u.unread_mentions,
                         u.last_read_message_id, u.last_read_at
                    FROM public.user_servers us
                    LEFT JOIN public.unread_counts u
                      ON u.user_id = us.user_id AND u.channel_id = NEW.channel_id
                   WHERE us.server_id = v_server
                     AND us.status = 'accepted'
                     AND us.user_id IS DISTINCT FROM NEW.created_by
                     AND (u.id IS NULL OR (u.read_seq = 0 AND u.skipped = 0 AND u.muted_at_seq IS NULL))
              ) t
             WHERE NOT (SELECT public.channel_is_restricted(NEW.channel_id))
                OR t.user_id IN (SELECT public.channel_viewer_ids(NEW.channel_id));
        ELSE
            PERFORM realtime.send(
                public.unread_change_payload('upsert', t.id, t.user_id, v_server, NEW.channel_id, NULL,
                                             1, t.unread_mentions, t.last_read_message_id,
                                             COALESCE(t.last_read_at, GREATEST(t.member_since, v_origin))),
                'user_event', 'user:' || t.user_id::text, true)
              FROM (
                  SELECT u.user_id, us.created_at AS member_since, u.id, u.unread_mentions,
                         u.last_read_message_id, u.last_read_at
                    FROM public.unread_counts u
                   CROSS JOIN LATERAL (
                       SELECT m.created_at
                         FROM public.user_servers m
                        WHERE m.user_id = u.user_id AND m.server_id = v_server AND m.status = 'accepted'
                        LIMIT 1
                   ) us
                   WHERE u.channel_id = NEW.channel_id
                     AND u.read_seq = v_prev
                     AND u.skipped = 0
                     AND u.muted_at_seq IS NULL
                     AND u.user_id IS DISTINCT FROM NEW.created_by
              ) t
             WHERE NOT (SELECT public.channel_is_restricted(NEW.channel_id))
                OR public.can_view_channel(t.user_id, NEW.channel_id);
        END IF;
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'handle_new_forum_post_unread broadcast failed: %', SQLERRM;
    END;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.handle_new_forum_post_unread() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER trigger_new_forum_post_unread
    AFTER INSERT ON public.threads
    FOR EACH ROW EXECUTE FUNCTION public.handle_new_forum_post_unread();

CREATE OR REPLACE TRIGGER trigger_settled_forum_post_unread
    AFTER UPDATE OF federation_status ON public.threads
    FOR EACH ROW
    WHEN (OLD.federation_status = 'stub' AND NEW.federation_status IS DISTINCT FROM 'stub'
          AND NEW.message_count > 0)
    EXECUTE FUNCTION public.handle_new_forum_post_unread();

COMMIT;

-- The policy, in a transaction of its own, created when absent: a policy statement locks
-- supautils' auth, realtime and storage tables to COMMIT (20261203100001).
BEGIN;

SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.thread_idle_sweep'::regclass
                                              AND polname = 'thread_idle_sweep_service_role') THEN
        CREATE POLICY thread_idle_sweep_service_role ON public.thread_idle_sweep
            AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END;
$$;

COMMIT;

NOTIFY pgrst, 'reload schema';
