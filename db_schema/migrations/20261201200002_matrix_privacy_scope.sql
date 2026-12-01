-- Matrix bridge privacy: a bridge speaks for the server's Matrix people only as far as it relays them.
--
-- A custom Matrix bot (configure_matrix_bridge) with one active pair reaches /bridge/v2/matrix/privacy
-- for its whole server. Through it, it lifted a person's opt-out recorded through another bridge, and
-- an erase deleted rows every bridge of the server relayed. The server's managed bridge
-- (matrix_bridges.bot_id) relays `!bridge-privacy` for every room it bridges and keeps the server's
-- reach. Discord calls name no bot and are unchanged.
--
--   bridge_remote_optouts.self_bot_id    the bot a person's own opt-out (self_opted_out) was recorded
--                                        through; NULL when the call named none
--   bridge_remote_optouts.erase_bot_ids  while erase_pending: the bots whose relayed rows the pending
--                                        erase is limited to; NULL: every relayed row of the author in
--                                        the server
--   bridge_privacy_bot_scope(server, platform, bot)
--                                        NULL for no bot or the server's managed Matrix bridge bot,
--                                        else {bot}
--   bridge_privacy_set_optout(server, platform, user, opted_out, bot)
--                                        as the four-argument form (20261115920001), which calls it with
--                                        no bot. An opt-out records the bot; an opt-in by a bot with a
--                                        scope lifts only an opt-out recorded through that bot and
--                                        otherwise answers the status unchanged.
--   bridge_privacy_erase(server, platform, user, limit, bot)
--                                        as the four-argument form, which calls it with no bot; the batch
--                                        and the pending erase are limited to the bot's scope
--   bridge_privacy_erase_core(server, platform, user, limit, bots)
--                                        as 20261123300005_bridge_erase_alert_threads.sql, the messages,
--                                        reactions and AutoMod events limited to rows bots in `bots`
--                                        wrote (bot_id); the four-argument form calls it with NULL
--   bridge_privacy_mark_pending(server, platform, user, asker, result, bots)
--                                        as 20261115900001_review_round4.sql: a batch with more joins
--                                        its scope to what is pending; a finished batch ends only the
--                                        part of the pending erase its scope covers
--   bridge_privacy_erase_tail            as 20261123300003_bridge_erase_batch_order.sql, in the pending
--                                        erase's scope
-- The forms without a bot keep their signatures and grants; each new form has no default, so a call
-- names one form (PGRST203).
--
-- Converges by state: rerunning changes nothing.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.bridge_remote_optouts ADD COLUMN IF NOT EXISTS self_bot_id uuid;
ALTER TABLE public.bridge_remote_optouts ADD COLUMN IF NOT EXISTS erase_bot_ids uuid[];

COMMENT ON COLUMN public.bridge_remote_optouts.self_bot_id IS
    'Bot the person''s own opt-out was recorded through; NULL when the call named none.';
COMMENT ON COLUMN public.bridge_remote_optouts.erase_bot_ids IS
    'While erase_pending: bots whose relayed rows the pending erase covers; NULL: every relayed row.';

CREATE OR REPLACE FUNCTION public.bridge_privacy_bot_scope(p_server_id uuid, p_platform text, p_bot_id uuid)
RETURNS uuid[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT CASE WHEN p_bot_id IS NULL
                  OR (p_platform = 'matrix' AND EXISTS (
                          SELECT 1 FROM public.matrix_bridges b WHERE b.server_id = p_server_id AND b.bot_id = p_bot_id))
                THEN NULL
                ELSE ARRAY[p_bot_id] END;
$$;

REVOKE ALL ON FUNCTION public.bridge_privacy_bot_scope(uuid, text, uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.bridge_privacy_erase_core(
    p_server_id uuid,
    p_platform text,
    p_remote_user_id text,
    p_limit integer,
    p_bot_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
-- A custom plan folds v_key into each statement, which proves the predicate of the platform's
-- partial indexes; a generic plan uses none of them.
SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
    v_key text := public.bridge_platform_author_key(p_platform);
    v_path text[] := ARRAY[public.bridge_platform_author_key(p_platform), 'id'];
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 200), 1), 500);
    v_channels uuid[];
    v_ids uuid[];
    v_notices uuid[];
    v_parents uuid[];
    v_renamed uuid[];
    v_renamed_more uuid[];
    v_federated uuid[];
    v_found integer;
    v_more boolean;
    v_reactions integer := 0;
    v_events integer := 0;
    v_event_ids uuid[];
    v_alerts integer := 0;
    v_alerts_deleted integer := 0;
    v_alert_parents uuid[];
    v_alert_threads uuid[];
    v_touched uuid[];
    v_touched_parents uuid[];
    v_gone uuid[];
    v_prev text := current_setting('harmony.silent_content_update', true);
BEGIN
    PERFORM public.bridge_privacy_check_subject(p_platform, p_remote_user_id);

    IF p_server_id IS NOT NULL THEN
        SELECT COALESCE(array_agg(c.id), ARRAY[]::uuid[]) INTO v_channels
          FROM public.channels c WHERE c.server_id = p_server_id;
    END IF;

    -- One statement per scope, each stating its index's predicate: messages_discord_author_idx
    -- (20261112600002) or messages_matrix_author_idx (20261117900003) for one author,
    -- messages_discord_relayed_channel (20261115800001) or messages_matrix_relayed_channel
    -- (20261117900003) for a server's relayed rows.
    IF p_remote_user_id IS NOT NULL THEN
        SELECT COALESCE(array_agg(s.id), ARRAY[]::uuid[]) INTO v_ids
          FROM (SELECT m.id
                  FROM public.messages m
                 WHERE m.metadata ? v_key
                   AND m.metadata #>> v_path = p_remote_user_id
                   AND (p_server_id IS NULL OR m.channel_id = ANY (v_channels))
                   AND (p_bot_ids IS NULL OR m.bot_id = ANY (p_bot_ids))
                 LIMIT v_limit
                   FOR UPDATE SKIP LOCKED) s;
    ELSIF p_server_id IS NOT NULL THEN
        SELECT COALESCE(array_agg(s.id), ARRAY[]::uuid[]) INTO v_ids
          FROM (SELECT m.id
                  FROM public.messages m
                 WHERE m.metadata ? v_key
                   AND m.channel_id = ANY (v_channels)
                   AND (p_bot_ids IS NULL OR m.bot_id = ANY (p_bot_ids))
                 LIMIT v_limit
                   FOR UPDATE SKIP LOCKED) s;
    ELSE
        SELECT COALESCE(array_agg(s.id), ARRAY[]::uuid[]) INTO v_ids
          FROM (SELECT m.id
                  FROM public.messages m
                 WHERE m.metadata ? v_key
                   AND (p_bot_ids IS NULL OR m.bot_id = ANY (p_bot_ids))
                 LIMIT v_limit
                   FOR UPDATE SKIP LOCKED) s;
    END IF;
    v_found := cardinality(v_ids);

    IF v_found > 0 THEN
        SELECT COALESCE(array_agg(m.id) FILTER (WHERE m.is_system IS TRUE), ARRAY[]::uuid[]),
               COALESCE(array_agg(m.id) FILTER (WHERE m.is_system IS NOT TRUE AND EXISTS (
                            SELECT 1 FROM public.threads t WHERE t.parent_message_id = m.id)), ARRAY[]::uuid[]),
               COALESCE(array_agg(m.id) FILTER (WHERE m.is_system IS NOT TRUE
                            AND m.is_deleted IS NOT TRUE
                            AND m.federation_status IS DISTINCT FROM 'skipped'
                            AND COALESCE(m.metadata ->> 'history_import', '') <> 'true'), ARRAY[]::uuid[])
          INTO v_notices, v_parents, v_federated
          FROM public.messages m
         WHERE m.id = ANY (v_ids);

        -- The threads the batch may empty, with their starters: the threads its rows are in or
        -- start (threads_pkey, idx_threads_parent_message).
        SELECT COALESCE(array_agg(s.id), ARRAY[]::uuid[]), COALESCE(array_agg(s.parent_message_id), ARRAY[]::uuid[])
          INTO v_touched, v_touched_parents
          FROM (SELECT t.id, t.parent_message_id
                  FROM public.threads t
                 WHERE t.id IN (SELECT m.thread_id FROM public.messages m
                                 WHERE m.id = ANY (v_ids) AND m.thread_id IS NOT NULL)
                UNION
                SELECT t.id, t.parent_message_id
                  FROM public.threads t
                 WHERE t.parent_message_id = ANY (v_ids)) s;

        -- A thread's title may be the author's text: the threads they started, and the threads on
        -- their messages, whose title the platform fills from the message, are renamed. Two statements,
        -- each on an index (threads.parent_message_id, the primary key); under one OR the planner
        -- read every thread.
        WITH r AS (
            UPDATE public.threads t
               SET name = 'Thread'
             WHERE t.parent_message_id = ANY (v_parents)
            RETURNING t.id)
        SELECT COALESCE(array_agg(r.id), ARRAY[]::uuid[]) INTO v_renamed FROM r;
        WITH r AS (
            UPDATE public.threads t
               SET name = 'Thread'
             WHERE t.id IN (SELECT CASE WHEN m.metadata ->> 'thread_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                                        THEN (m.metadata ->> 'thread_id')::uuid END
                              FROM public.messages m
                             WHERE m.id = ANY (v_notices) AND m.metadata ->> 'type' = 'thread_created')
            RETURNING t.id)
        SELECT COALESCE(array_agg(r.id), ARRAY[]::uuid[]) INTO v_renamed_more FROM r;
        v_renamed := v_renamed || v_renamed_more;

        PERFORM set_config('harmony.silent_content_update', 'true', true);
        UPDATE public.messages m
           SET metadata = (m.metadata - v_key)
                          || CASE WHEN m.metadata ->> 'type' = 'thread_created'
                                  THEN jsonb_build_object('thread_name', 'Thread') ELSE '{}'::jsonb END
         WHERE m.id = ANY (v_notices);
        -- The notices of the renamed threads others started repeat the title
        -- (messages_thread_created_notice).
        IF cardinality(v_renamed) > 0 THEN
            UPDATE public.messages m
               SET metadata = m.metadata || jsonb_build_object('thread_name', 'Thread')
             WHERE m.metadata ->> 'type' = 'thread_created'
               AND m.metadata ->> 'thread_id' = ANY (SELECT x::text FROM unnest(v_renamed) x)
               AND m.metadata ->> 'thread_name' IS DISTINCT FROM 'Thread';
        END IF;
        PERFORM set_config('harmony.silent_content_update', COALESCE(v_prev, ''), true);

        -- Notifications quoting an erased message carry its text and its author's name and picture
        -- (idx_notifications_message_id).
        DELETE FROM public.notifications n
         WHERE n.data ? 'message_id'
           AND n.data ->> 'message_id' = ANY (
                   SELECT x::text FROM unnest(v_ids) x WHERE NOT (x = ANY (v_notices)));

        -- Queues the federated Delete of each row that federated.
        UPDATE public.messages m
           SET is_deleted = true
         WHERE m.id = ANY (v_federated);

        UPDATE public.messages m
           SET is_deleted = true,
               content = '[{"type": "text", "text": ""}]'::jsonb,
               metadata = jsonb_build_object('bridge_erased', true)
                          || jsonb_strip_nulls(jsonb_build_object(
                                 'bot', m.metadata -> 'bot',
                                 'created_via', m.metadata -> 'created_via',
                                 'history_import', m.metadata -> 'history_import'))
         WHERE m.id = ANY (v_parents);

        DELETE FROM public.messages m
         WHERE m.id = ANY (v_ids)
           AND NOT (m.id = ANY (v_notices))
           AND NOT (m.id = ANY (v_parents));

        -- A thread the batch emptied went with its last message (delete_emptied_thread). Its
        -- notices (messages_thread_created_notice) and the erased starter kept for it go too, or a
        -- re-import posts a second notice beside the first.
        SELECT COALESCE(array_agg(g.id), ARRAY[]::uuid[]) INTO v_gone
          FROM unnest(v_touched) g(id)
         WHERE NOT EXISTS (SELECT 1 FROM public.threads t WHERE t.id = g.id);
        IF cardinality(v_gone) > 0 THEN
            DELETE FROM public.messages m
             WHERE m.metadata ->> 'type' = 'thread_created'
               AND m.metadata ->> 'thread_id' = ANY (SELECT x::text FROM unnest(v_gone) x);
            DELETE FROM public.messages m
             WHERE m.id IN (SELECT p.parent FROM unnest(v_touched, v_touched_parents) p(id, parent)
                             WHERE p.id = ANY (v_gone))
               AND m.is_deleted IS TRUE
               AND m.metadata ->> 'bridge_erased' = 'true';
        END IF;
    END IF;

    -- SKIP LOCKED passes over a row another transaction holds: a short batch is the last only
    -- when no row of the author is left.
    v_more := v_found >= v_limit;
    IF NOT v_more THEN
        IF p_remote_user_id IS NOT NULL THEN
            v_more := EXISTS (SELECT 1 FROM public.messages m
                               WHERE m.metadata ? v_key
                                 AND m.metadata #>> v_path = p_remote_user_id
                                 AND (p_server_id IS NULL OR m.channel_id = ANY (v_channels))
                                 AND (p_bot_ids IS NULL OR m.bot_id = ANY (p_bot_ids)));
        ELSIF p_server_id IS NOT NULL THEN
            v_more := EXISTS (SELECT 1 FROM public.messages m
                               WHERE m.metadata ? v_key AND m.channel_id = ANY (v_channels)
                                 AND (p_bot_ids IS NULL OR m.bot_id = ANY (p_bot_ids)));
        ELSE
            v_more := EXISTS (SELECT 1 FROM public.messages m WHERE m.metadata ? v_key
                                 AND (p_bot_ids IS NULL OR m.bot_id = ANY (p_bot_ids)));
        END IF;
    END IF;

    -- Reactions and AutoMod events once the messages are gone, `limit` of each per call. Each
    -- statement states the predicate of idx_reactions_discord_author (20261115600001) or
    -- idx_reactions_matrix_author (20261117900003), or of idx_automod_events_author_key
    -- (20261115600001), so a batch reads the author's rows only.
    IF NOT v_more THEN
        IF p_remote_user_id IS NOT NULL AND p_server_id IS NOT NULL THEN
            DELETE FROM public.reactions r
             WHERE r.id IN (SELECT r2.id FROM public.reactions r2
                             WHERE r2.metadata ? v_key
                               AND r2.channel_id = ANY (v_channels)
                               AND r2.metadata #>> v_path = p_remote_user_id
                               AND (p_bot_ids IS NULL OR r2.bot_id = ANY (p_bot_ids))
                             LIMIT v_limit);
        ELSIF p_remote_user_id IS NOT NULL THEN
            DELETE FROM public.reactions r
             WHERE r.id IN (SELECT r2.id FROM public.reactions r2
                             WHERE r2.metadata ? v_key
                               AND r2.metadata #>> v_path = p_remote_user_id
                               AND (p_bot_ids IS NULL OR r2.bot_id = ANY (p_bot_ids))
                             LIMIT v_limit);
        ELSIF p_server_id IS NOT NULL THEN
            DELETE FROM public.reactions r
             WHERE r.id IN (SELECT r2.id FROM public.reactions r2
                             WHERE r2.metadata ? v_key
                               AND r2.channel_id = ANY (v_channels)
                               AND (p_bot_ids IS NULL OR r2.bot_id = ANY (p_bot_ids))
                             LIMIT v_limit);
        ELSE
            DELETE FROM public.reactions r
             WHERE r.id IN (SELECT r2.id FROM public.reactions r2
                             WHERE r2.metadata ? v_key
                               AND (p_bot_ids IS NULL OR r2.bot_id = ANY (p_bot_ids))
                             LIMIT v_limit);
        END IF;
        GET DIAGNOSTICS v_reactions = ROW_COUNT;

        IF p_remote_user_id IS NOT NULL THEN
            WITH gone AS (
                DELETE FROM public.automod_events e
                 WHERE e.id IN (SELECT e2.id FROM public.automod_events e2
                                 WHERE e2.details ? 'author_key'
                                   AND (p_server_id IS NULL OR e2.server_id = p_server_id)
                                   AND e2.details ->> 'author_key' = p_platform || ':' || p_remote_user_id
                                   AND (p_bot_ids IS NULL OR e2.bot_id = ANY (p_bot_ids))
                                 LIMIT v_limit)
                RETURNING e.id)
            SELECT COALESCE(array_agg(gone.id), ARRAY[]::uuid[]) INTO v_event_ids FROM gone;
        ELSE
            WITH gone AS (
                DELETE FROM public.automod_events e
                 WHERE e.id IN (SELECT e2.id FROM public.automod_events e2
                                 WHERE e2.details ? 'author_key'
                                   AND (p_server_id IS NULL OR e2.server_id = p_server_id)
                                   AND e2.details ->> 'author_key' LIKE p_platform || ':%'
                                   AND (p_bot_ids IS NULL OR e2.bot_id = ANY (p_bot_ids))
                                 LIMIT v_limit)
                RETURNING e.id)
            SELECT COALESCE(array_agg(gone.id), ARRAY[]::uuid[]) INTO v_event_ids FROM gone;
        END IF;
        v_events := cardinality(v_event_ids);
        -- The alerts AutoMod posted for these events quote the author's name and text
        -- (automod_post_alert; messages_automod_alert_event). An alert a thread starts on stays as
        -- an empty deleted row, so the thread and its replies stay; the others go.
        IF v_events > 0 THEN
            WITH kept AS (
                UPDATE public.messages m
                   SET is_deleted = true,
                       content = '[{"type": "text", "text": ""}]'::jsonb,
                       metadata = jsonb_build_object('bridge_erased', true)
                 WHERE m.metadata ->> 'type' = 'automod_alert'
                   AND m.metadata #>> '{automod,event_id}' = ANY (SELECT x::text FROM unnest(v_event_ids) x)
                   AND EXISTS (SELECT 1 FROM public.threads t WHERE t.parent_message_id = m.id)
                RETURNING m.id)
            SELECT COALESCE(array_agg(kept.id), ARRAY[]::uuid[]) INTO v_alert_parents FROM kept;
            v_alerts := cardinality(v_alert_parents);
            -- The title of a thread on an alert may be the alert's text, and its notice repeats it.
            IF v_alerts > 0 THEN
                WITH r AS (
                    UPDATE public.threads t
                       SET name = 'Thread'
                     WHERE t.parent_message_id = ANY (v_alert_parents)
                    RETURNING t.id)
                SELECT COALESCE(array_agg(r.id), ARRAY[]::uuid[]) INTO v_alert_threads FROM r;
                PERFORM set_config('harmony.silent_content_update', 'true', true);
                UPDATE public.messages m
                   SET metadata = m.metadata || jsonb_build_object('thread_name', 'Thread')
                 WHERE m.metadata ->> 'type' = 'thread_created'
                   AND m.metadata ->> 'thread_id' = ANY (SELECT x::text FROM unnest(v_alert_threads) x)
                   AND m.metadata ->> 'thread_name' IS DISTINCT FROM 'Thread';
                PERFORM set_config('harmony.silent_content_update', COALESCE(v_prev, ''), true);
            END IF;
            DELETE FROM public.messages m
             WHERE m.metadata ->> 'type' = 'automod_alert'
               AND m.metadata #>> '{automod,event_id}' = ANY (SELECT x::text FROM unnest(v_event_ids) x);
            GET DIAGNOSTICS v_alerts_deleted = ROW_COUNT;
            v_alerts := v_alerts + v_alerts_deleted;
        END IF;
        v_more := v_reactions >= v_limit OR v_events >= v_limit;

        -- SKIP LOCKED: an import call holds its job row while it waits for this author's lock (a
        -- thread notice of theirs, a batch into a thread this erase renamed); a wait for the row
        -- here closes the cycle. A job passed over keeps the erase pending.
        IF NOT v_more AND p_platform = 'discord' THEN
            UPDATE public.discord_bridge_imports i
               SET requested_by_remote = NULL
             WHERE i.id IN (SELECT i2.id
                              FROM public.discord_bridge_imports i2
                             WHERE i2.requested_by_remote IS NOT NULL
                               AND (p_remote_user_id IS NULL OR i2.requested_by_remote ->> 'id' = p_remote_user_id)
                               AND (p_server_id IS NULL OR i2.bridge_id IN (
                                        SELECT b.id FROM public.discord_bridges b WHERE b.server_id = p_server_id))
                               FOR UPDATE SKIP LOCKED);
            v_more := EXISTS (SELECT 1
                                FROM public.discord_bridge_imports i
                               WHERE i.requested_by_remote IS NOT NULL
                                 AND (p_remote_user_id IS NULL OR i.requested_by_remote ->> 'id' = p_remote_user_id)
                                 AND (p_server_id IS NULL OR i.bridge_id IN (
                                          SELECT b.id FROM public.discord_bridges b WHERE b.server_id = p_server_id)));
        END IF;
    END IF;

    -- erased: messages; removed: every row deleted or emptied, reactions, events and alerts too.
    RETURN jsonb_build_object('erased', v_found, 'more', v_more,
                              'removed', v_found + v_reactions + v_events + v_alerts);
END;
$$;

REVOKE ALL ON FUNCTION public.bridge_privacy_erase_core(uuid, text, text, integer, uuid[])
    FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.bridge_privacy_erase_core(
    p_server_id uuid,
    p_platform text,
    p_remote_user_id text,
    p_limit integer)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT public.bridge_privacy_erase_core(p_server_id, p_platform, p_remote_user_id, p_limit, NULL::uuid[]);
$$;

REVOKE ALL ON FUNCTION public.bridge_privacy_erase_core(uuid, text, text, integer)
    FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.bridge_privacy_mark_pending(
    p_server_id uuid, p_platform text, p_remote_user_id text, p_asker text, p_result jsonb, p_bot_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_row public.bridge_remote_optouts;
    v_pending text;
    v_bots uuid[];
BEGIN
    SELECT * INTO v_row FROM public.bridge_remote_optouts o
     WHERE o.server_id = p_server_id AND o.platform = p_platform AND o.remote_user_id = p_remote_user_id
       FOR UPDATE;
    IF NOT FOUND THEN
        RETURN p_result;
    END IF;
    IF COALESCE((p_result ->> 'more')::boolean, false) THEN
        v_pending := CASE WHEN p_asker = 'self' OR v_row.erase_pending = 'self' THEN 'self' ELSE 'manager' END;
        v_bots := CASE WHEN p_bot_ids IS NULL OR (v_row.erase_pending IS NOT NULL AND v_row.erase_bot_ids IS NULL) THEN NULL
                       WHEN v_row.erase_pending IS NULL THEN p_bot_ids
                       ELSE ARRAY(SELECT DISTINCT x FROM unnest(v_row.erase_bot_ids || p_bot_ids) x ORDER BY 1) END;
    ELSIF v_row.erase_pending IS NOT NULL AND p_bot_ids IS NOT NULL THEN
        -- The asker's rows are gone; another asker's part stays pending.
        v_bots := CASE WHEN v_row.erase_bot_ids IS NOT NULL
                       THEN ARRAY(SELECT x FROM unnest(v_row.erase_bot_ids) x WHERE NOT (x = ANY (p_bot_ids)) ORDER BY 1) END;
        IF v_bots IS NULL OR cardinality(v_bots) > 0 THEN
            v_pending := v_row.erase_pending;
        END IF;
    END IF;
    IF v_pending IS NULL THEN
        v_bots := NULL;
    END IF;
    UPDATE public.bridge_remote_optouts o
       SET erase_pending = v_pending, erase_bot_ids = v_bots
     WHERE o.server_id = p_server_id AND o.platform = p_platform AND o.remote_user_id = p_remote_user_id
       AND (o.erase_pending, o.erase_bot_ids) IS DISTINCT FROM (v_pending, v_bots);
    RETURN p_result;
END;
$$;

REVOKE ALL ON FUNCTION public.bridge_privacy_mark_pending(uuid, text, text, text, jsonb, uuid[])
    FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.bridge_privacy_mark_pending(
    p_server_id uuid, p_platform text, p_remote_user_id text, p_asker text, p_result jsonb)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT public.bridge_privacy_mark_pending(p_server_id, p_platform, p_remote_user_id, p_asker, p_result, NULL::uuid[]);
$$;

REVOKE ALL ON FUNCTION public.bridge_privacy_mark_pending(uuid, text, text, text, jsonb)
    FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.bridge_privacy_set_optout(
    p_server_id uuid,
    p_platform text,
    p_remote_user_id text,
    p_opted_out boolean,
    p_bot_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    PERFORM public.bridge_privacy_check_subject(p_platform, p_remote_user_id);
    IF p_remote_user_id IS NULL OR p_opted_out IS NULL THEN
        RAISE EXCEPTION 'invalid_remote_user' USING ERRCODE = '22023';
    END IF;
    IF p_opted_out THEN
        PERFORM pg_advisory_xact_lock(public.bridge_author_lock_key(p_server_id, p_platform, p_remote_user_id));
        INSERT INTO public.bridge_remote_optouts AS o (server_id, platform, remote_user_id, source, self_opted_out, self_bot_id)
        VALUES (p_server_id, p_platform, p_remote_user_id, 'self', true, p_bot_id)
        ON CONFLICT (server_id, platform, remote_user_id)
            DO UPDATE SET self_opted_out = true, self_bot_id = EXCLUDED.self_bot_id WHERE NOT o.self_opted_out;
    ELSE
        -- A bridge without the server's reach lifts the opt-outs recorded through it alone.
        IF public.bridge_privacy_bot_scope(p_server_id, p_platform, p_bot_id) IS NOT NULL
           AND EXISTS (SELECT 1 FROM public.bridge_remote_optouts o
                        WHERE o.server_id = p_server_id AND o.platform = p_platform
                          AND o.remote_user_id = p_remote_user_id AND o.self_opted_out
                          AND o.self_bot_id IS DISTINCT FROM p_bot_id) THEN
            RETURN public.bridge_privacy_status(p_server_id, p_platform, p_remote_user_id);
        END IF;
        -- The user's own choice only: a manager's or admin's removal stays.
        DELETE FROM public.bridge_remote_optouts o
         WHERE o.server_id = p_server_id AND o.platform = p_platform
           AND o.remote_user_id = p_remote_user_id AND o.source = 'self';
        IF NOT FOUND THEN
            UPDATE public.bridge_remote_optouts o
               SET self_opted_out = false, self_bot_id = NULL
             WHERE o.server_id = p_server_id AND o.platform = p_platform
               AND o.remote_user_id = p_remote_user_id AND o.self_opted_out;
        END IF;
    END IF;
    IF FOUND THEN
        PERFORM public.bridge_privacy_changed(p_server_id);
    END IF;
    RETURN public.bridge_privacy_status(p_server_id, p_platform, p_remote_user_id);
END;
$$;

REVOKE ALL ON FUNCTION public.bridge_privacy_set_optout(uuid, text, text, boolean, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bridge_privacy_set_optout(uuid, text, text, boolean, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.bridge_privacy_set_optout(
    p_server_id uuid,
    p_platform text,
    p_remote_user_id text,
    p_opted_out boolean)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT public.bridge_privacy_set_optout(p_server_id, p_platform, p_remote_user_id, p_opted_out, NULL::uuid);
$$;

REVOKE ALL ON FUNCTION public.bridge_privacy_set_optout(uuid, text, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bridge_privacy_set_optout(uuid, text, text, boolean) TO service_role;

CREATE OR REPLACE FUNCTION public.bridge_privacy_erase(
    p_server_id uuid,
    p_platform text,
    p_remote_user_id text,
    p_limit integer,
    p_bot_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_scope uuid[] := public.bridge_privacy_bot_scope(p_server_id, p_platform, p_bot_id);
BEGIN
    PERFORM public.bridge_privacy_check_subject(p_platform, p_remote_user_id);
    IF p_server_id IS NULL OR p_remote_user_id IS NULL THEN
        RAISE EXCEPTION 'invalid_remote_user' USING ERRCODE = '22023';
    END IF;
    PERFORM pg_advisory_xact_lock(public.bridge_author_lock_key(p_server_id, p_platform, p_remote_user_id));
    INSERT INTO public.bridge_remote_optouts AS o (server_id, platform, remote_user_id, source, self_opted_out, self_bot_id)
    VALUES (p_server_id, p_platform, p_remote_user_id, 'self', true, p_bot_id)
    ON CONFLICT (server_id, platform, remote_user_id)
        DO UPDATE SET self_opted_out = true, self_bot_id = EXCLUDED.self_bot_id WHERE NOT o.self_opted_out;
    IF FOUND THEN
        PERFORM public.bridge_privacy_changed(p_server_id);
    END IF;
    RETURN jsonb_build_object('opted_out', true)
           || public.bridge_privacy_mark_pending(p_server_id, p_platform, p_remote_user_id, 'self',
                  public.bridge_privacy_erase_core(p_server_id, p_platform, p_remote_user_id, p_limit, v_scope),
                  v_scope);
END;
$$;

REVOKE ALL ON FUNCTION public.bridge_privacy_erase(uuid, text, text, integer, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bridge_privacy_erase(uuid, text, text, integer, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.bridge_privacy_erase(
    p_server_id uuid,
    p_platform text,
    p_remote_user_id text,
    p_limit integer DEFAULT 200)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT public.bridge_privacy_erase(p_server_id, p_platform, p_remote_user_id, p_limit, NULL::uuid);
$$;

REVOKE ALL ON FUNCTION public.bridge_privacy_erase(uuid, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bridge_privacy_erase(uuid, text, text, integer) TO service_role;

CREATE OR REPLACE FUNCTION public.bridge_privacy_erase_tail(
    p_server_id uuid,
    p_platform text,
    p_remote_user_id text,
    p_limit integer DEFAULT 200)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_row public.bridge_remote_optouts;
BEGIN
    PERFORM public.bridge_privacy_check_subject(p_platform, p_remote_user_id);
    IF p_server_id IS NULL OR p_remote_user_id IS NULL THEN
        RAISE EXCEPTION 'invalid_remote_user' USING ERRCODE = '22023';
    END IF;
    -- The batches after the first, while the asker's decision stands: an opt-in or a restore
    -- meanwhile ends the erase, and is not undone. The row stays locked through the batch, so an
    -- opt-in or a restore waits for a batch already running.
    SELECT o.* INTO v_row FROM public.bridge_remote_optouts o
     WHERE o.server_id = p_server_id AND o.platform = p_platform AND o.remote_user_id = p_remote_user_id
       FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('opted_out', false, 'erased', 0, 'more', false);
    END IF;
    IF NOT public.bridge_privacy_erase_stands(v_row) THEN
        UPDATE public.bridge_remote_optouts o
           SET erase_pending = NULL, erase_bot_ids = NULL
         WHERE o.server_id = p_server_id AND o.platform = p_platform
           AND o.remote_user_id = p_remote_user_id
           AND (o.erase_pending IS NOT NULL OR o.erase_bot_ids IS NOT NULL);
        RETURN jsonb_build_object('opted_out', true, 'erased', 0, 'more', false);
    END IF;
    RETURN jsonb_build_object('opted_out', true)
           || public.bridge_privacy_mark_pending(p_server_id, p_platform, p_remote_user_id, v_row.erase_pending,
                  public.bridge_privacy_erase_core(p_server_id, p_platform, p_remote_user_id, p_limit, v_row.erase_bot_ids),
                  v_row.erase_bot_ids);
END;
$$;

REVOKE ALL ON FUNCTION public.bridge_privacy_erase_tail(uuid, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bridge_privacy_erase_tail(uuid, text, text, integer) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
