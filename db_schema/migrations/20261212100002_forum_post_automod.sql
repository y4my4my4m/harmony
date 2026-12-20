-- AutoMod on forum posts: the record of a blocked post, and the title judged with the starter.
--
-- A starter AutoMod drops takes its post with it: create_forum_post and execute_channel_webhook
-- roll the post back in a subtransaction, and AutoMod's event, alert and timeout go with it.
-- Both note the record while it is made and make it again after the rollback
-- (forum_post_blocked, 20261203100001_forum_channels.sql).
--
-- harmony.automod_noted
--   Transaction-local. Unset or '' outside a noting caller; else a JSON array, one object of
--   automod_record_match's arguments per call, in call order.
--   automod_record_match      as 20261117900002_matrix_authors.sql; appends its arguments while
--                             the setting holds an array.
--   automod_singular_request  false while the setting is set: the caller answers with a row of
--                             its own, whatever the request's Accept. automod_thread_name_guard
--                             (20261203100001) sets it for this alone.
--
-- harmony.forum_starter
--   Transaction-local. The thread id of the post whose starter create_forum_post or
--   execute_channel_webhook (20261203100002_forum_bot_posts.sql) inserts.
--   automod_message_guard     as 20261110900004_history_import_quiet.sql; that starter is judged
--                             with its post's title: ahead of a readable starter's parts, in
--                             place of an encrypted starter's.
--
-- Cost on a message insert: one comparison for a top-level message; for a thread message one
-- current_setting() read and a uuid-to-text cast, 0.17 us (10^6 iterations in plpgsql,
-- PostgreSQL 15.8).
--
-- Converges by state.

BEGIN;

CREATE OR REPLACE FUNCTION public.automod_singular_request()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $$
BEGIN
    IF COALESCE(current_setting('harmony.automod_noted', true), '') <> '' THEN
        RETURN false;
    END IF;
    RETURN COALESCE(
        (NULLIF(current_setting('request.headers', true), '')::jsonb ->> 'accept')
            LIKE '%application/vnd.pgrst.object%',
        false);
EXCEPTION WHEN invalid_text_representation THEN
    RETURN false;
END;
$$;

CREATE OR REPLACE FUNCTION public.automod_record_match(
    p_server_id uuid, p_channel_id uuid, p_user_id uuid, p_bot_id uuid, p_message_id uuid,
    p_event_type text, p_rule jsonb, p_hit text, p_blocked boolean, p_content jsonb,
    p_alert_channel uuid, p_author_key text, p_author_name text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_rule_id uuid := (p_rule ->> 'id')::uuid;
    v_timeout integer := COALESCE((p_rule -> 'a' ->> 'timeout_seconds')::integer, 0);
    v_alert boolean := COALESCE((p_rule -> 'a' ->> 'alert')::boolean, false);
    v_actions text[] := '{}'::text[];
    v_excerpt text := left(public.automod_message_text(p_content), 1000);
    v_event uuid;
    v_author text;
    v_relayed jsonb := CASE WHEN p_author_key IS NOT NULL
                            THEN jsonb_build_object('author_key', p_author_key, 'author_name', p_author_name)
                            ELSE '{}'::jsonb END;
    v_channel_name text;
    v_verb text;
BEGIN
    IF left(COALESCE(current_setting('harmony.automod_noted', true), ''), 1) = '[' THEN
        PERFORM set_config('harmony.automod_noted',
            (current_setting('harmony.automod_noted')::jsonb || jsonb_build_array(jsonb_build_object(
                'server_id', p_server_id, 'channel_id', p_channel_id, 'user_id', p_user_id,
                'bot_id', p_bot_id, 'message_id', p_message_id, 'event_type', p_event_type,
                'rule', p_rule, 'hit', p_hit, 'blocked', p_blocked, 'content', p_content,
                'alert_channel', p_alert_channel, 'author_key', p_author_key,
                'author_name', p_author_name)))::text,
            true);
    END IF;

    IF p_blocked THEN v_actions := v_actions || 'block'::text; END IF;
    IF v_alert THEN v_actions := v_actions || 'alert'::text; END IF;
    IF v_timeout > 0 AND p_user_id IS NOT NULL THEN v_actions := v_actions || 'timeout'::text; END IF;

    IF p_user_id IS NOT NULL THEN
        SELECT e.id INTO v_event
          FROM public.automod_events e
         WHERE e.user_id = p_user_id
           AND e.last_hit_at > now() - interval '30 seconds'
           AND e.server_id = p_server_id
           AND e.rule_id = v_rule_id
           AND e.event_type = p_event_type
         ORDER BY e.last_hit_at DESC
         LIMIT 1
         FOR UPDATE;
    ELSE
        SELECT e.id INTO v_event
          FROM public.automod_events e
         WHERE e.server_id = p_server_id
           AND e.created_at > now() - interval '1 day'
           AND e.last_hit_at > now() - interval '30 seconds'
           AND e.user_id IS NULL
           AND e.bot_id IS NOT DISTINCT FROM p_bot_id
           AND (e.details ->> 'author_key') IS NOT DISTINCT FROM p_author_key
           AND e.rule_id = v_rule_id
           AND e.event_type = p_event_type
         ORDER BY e.last_hit_at DESC
         LIMIT 1
         FOR UPDATE;
    END IF;

    IF v_event IS NOT NULL THEN
        UPDATE public.automod_events e
           SET hits = e.hits + 1,
               last_hit_at = now(),
               channel_id = p_channel_id,
               message_id = p_message_id,
               matched = left(p_hit, 200),
               content_excerpt = v_excerpt,
               actions = ARRAY(SELECT DISTINCT x FROM unnest(e.actions || v_actions) x ORDER BY 1)
         WHERE e.id = v_event;
    ELSE
        INSERT INTO public.automod_events (
            server_id, channel_id, user_id, bot_id, message_id, rule_id, rule_name, rule_type,
            event_type, actions, matched, content_excerpt, details)
        VALUES (
            p_server_id, p_channel_id, p_user_id, p_bot_id, p_message_id, v_rule_id,
            p_rule ->> 'name', p_rule ->> 'type', p_event_type,
            ARRAY(SELECT x FROM unnest(v_actions) x ORDER BY 1), left(p_hit, 200), v_excerpt,
            v_relayed)
        RETURNING id INTO v_event;

        IF v_alert AND p_alert_channel IS NOT NULL THEN
            SELECT COALESCE(p.username, 'unknown') INTO v_author FROM public.profiles p WHERE p.id = p_user_id;
            IF p_user_id IS NULL AND p_author_key IS NOT NULL THEN
                v_author := COALESCE(p_author_name, p_author_key)
                            || CASE WHEN p_author_key LIKE 'matrix:%' THEN ' (Matrix)' ELSE ' (Discord)' END;
            ELSIF p_user_id IS NULL THEN
                SELECT COALESCE(b.display_name, b.username, 'a bot') INTO v_author FROM public.bots b WHERE b.id = p_bot_id;
            END IF;
            SELECT c.name INTO v_channel_name FROM public.channels c WHERE c.id = p_channel_id;
            v_verb := CASE WHEN p_blocked THEN 'blocked' ELSE 'flagged' END;
            PERFORM public.automod_post_alert(
                p_alert_channel, v_event,
                format('AutoMod %s %s from @%s in #%s (%s)%s',
                       v_verb,
                       CASE WHEN p_event_type = 'edit' THEN 'an edit' ELSE 'a message' END,
                       COALESCE(v_author, 'unknown'), COALESCE(v_channel_name, 'unknown'),
                       p_rule ->> 'name',
                       CASE WHEN v_excerpt IS NOT NULL THEN E'\n> ' || left(replace(v_excerpt, E'\n', ' '), 300) ELSE '' END),
                jsonb_build_object(
                    'event_type', p_event_type, 'rule_id', v_rule_id, 'rule_name', p_rule ->> 'name',
                    'rule_type', p_rule ->> 'type', 'user_id', p_user_id, 'bot_id', p_bot_id,
                    'channel_id', p_channel_id, 'message_id', p_message_id, 'actions', to_jsonb(v_actions),
                    'matched', left(p_hit, 200), 'excerpt', left(v_excerpt, 300)) || v_relayed);
        END IF;
    END IF;

    IF v_timeout > 0 AND p_user_id IS NOT NULL THEN
        INSERT INTO public.server_member_timeouts (server_id, user_id, until, reason, source)
        VALUES (p_server_id, p_user_id, now() + make_interval(secs => v_timeout),
                left('AutoMod: ' || (p_rule ->> 'name'), 512), 'automod')
        ON CONFLICT (server_id, user_id) DO UPDATE
           SET until = GREATEST(
                   CASE WHEN public.server_member_timeouts.until > now() THEN public.server_member_timeouts.until END,
                   EXCLUDED.until),
               reason = EXCLUDED.reason,
               source = EXCLUDED.source,
               created_by = NULL,
               created_at = now();
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.automod_message_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_judged public.messages;
    v_title text;
BEGIN
    -- Imported history is not moderated. Read inline: this trigger function runs as the caller, who cannot execute the flag reader.
    IF current_setting('harmony.history_import', true) = 'true' THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.content IS NOT DISTINCT FROM OLD.content THEN
        RETURN NEW;
    END IF;
    -- anon never passes messages_insert_member; RLS rejects the row.
    IF current_user = 'anon' THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'INSERT' AND NEW.thread_id IS NOT NULL THEN
        IF NEW.thread_id::text = current_setting('harmony.forum_starter', true) THEN
            SELECT t.name INTO v_title FROM public.threads t WHERE t.id = NEW.thread_id;
            v_judged := NEW;
            IF NEW.encrypted IS TRUE THEN
                v_judged.encrypted := false;
                v_judged.content := jsonb_build_array(jsonb_build_object('type', 'text', 'text', v_title));
            ELSE
                v_judged.content := jsonb_build_array(jsonb_build_object('type', 'text', 'text', v_title))
                                    || CASE WHEN jsonb_typeof(NEW.content) = 'array' THEN NEW.content
                                            ELSE '[]'::jsonb END;
            END IF;
            IF public.automod_check_message(v_judged, TG_OP, current_user::text) THEN
                RETURN NEW;
            END IF;
            RETURN NULL;
        END IF;
    END IF;
    IF public.automod_check_message(NEW, TG_OP, current_user::text) THEN
        RETURN NEW;
    END IF;
    RETURN NULL;
END;
$function$;

COMMIT;
