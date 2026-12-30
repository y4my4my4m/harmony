-- A pin posts a notice in its channel or conversation.
--
-- metadata of the notice: type 'message_pinned', actor_id the member who pinned, message_id the
-- pinned message, thread_id the thread it is in. Pins are the channel's, so the notice of a
-- thread's message is in the channel, not in the thread. The notice stays when the message is
-- unpinned.

-- As 20261027200001, with the notice.
CREATE OR REPLACE FUNCTION public.pin_message(p_message_id uuid, p_user_id uuid DEFAULT auth.uid()) RETURNS boolean
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
    AS $$
DECLARE
    v_channel_id uuid;
    v_conversation_id uuid;
    v_server_id uuid;
    v_pin_count integer;
    v_max_pins integer := 50;
    v_thread_id uuid;
    v_channel_type integer;
BEGIN
    -- A client acts as its own profile; p_user_id is honoured only for trusted roles.
    IF current_setting('role', true) IN ('anon', 'authenticated') THEN
        p_user_id := public.get_current_profile_id();
        IF p_user_id IS NULL THEN
            RAISE EXCEPTION 'Unauthorized: Authentication required';
        END IF;
    END IF;

    SELECT channel_id, conversation_id, thread_id INTO v_channel_id, v_conversation_id, v_thread_id
    FROM "public"."messages"
    WHERE id = p_message_id AND NOT is_deleted;

    IF v_channel_id IS NULL AND v_conversation_id IS NULL THEN
        RAISE EXCEPTION 'Message not found or already deleted';
    END IF;

    IF v_channel_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM "public"."channels" c JOIN "public"."servers" s ON s.id = c.server_id
         WHERE c.id = v_channel_id AND s.is_local_server) THEN
        RAISE EXCEPTION 'Pins of this server are set on its home instance' USING ERRCODE = '42501';
    END IF;

    IF EXISTS (SELECT 1 FROM "public"."messages" WHERE id = p_message_id AND is_pinned = true) THEN
        RETURN true;
    END IF;

    IF v_channel_id IS NOT NULL THEN
        SELECT server_id, type INTO v_server_id, v_channel_type
        FROM "public"."channels"
        WHERE id = v_channel_id;

        SELECT COUNT(*) INTO v_pin_count
        FROM "public"."messages"
        WHERE channel_id = v_channel_id AND is_pinned = true;

        IF v_pin_count >= v_max_pins THEN
            RAISE EXCEPTION 'Maximum pin limit (%) reached for this channel', v_max_pins;
        END IF;

        IF NOT (
            "public"."has_permission"(p_user_id, v_server_id, 'PIN_MESSAGES', v_channel_id)
            OR
            "public"."has_permission"(p_user_id, v_server_id, 'MANAGE_MESSAGES', v_channel_id)
        ) THEN
            RAISE EXCEPTION 'Permission denied: cannot pin messages';
        END IF;
    END IF;

    IF v_conversation_id IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1 FROM "public"."conversation_participants"
            WHERE conversation_id = v_conversation_id AND user_id = p_user_id AND left_at IS NULL
        ) THEN
            RAISE EXCEPTION 'Permission denied: not a participant in this conversation';
        END IF;

        SELECT COUNT(*) INTO v_pin_count
        FROM "public"."messages"
        WHERE conversation_id = v_conversation_id AND is_pinned = true;

        IF v_pin_count >= v_max_pins THEN
            RAISE EXCEPTION 'Maximum pin limit (%) reached for this conversation', v_max_pins;
        END IF;
    END IF;

    UPDATE "public"."messages"
    SET
        is_pinned = true,
        pinned_at = NOW(),
        pinned_by = p_user_id
    WHERE id = p_message_id AND is_pinned IS NOT TRUE;

    -- Pinned by a concurrent call, which wrote the notice.
    IF NOT FOUND THEN
        RETURN true;
    END IF;

    -- A forum (type 15) shows no messages of its own. A blocked member writes nothing into the
    -- direct conversation. A message pinned again within 10 minutes keeps its first notice.
    IF v_channel_type IS NOT DISTINCT FROM 15
       OR (v_conversation_id IS NOT NULL AND public.dm_conversation_blocked(v_conversation_id, p_user_id))
       OR EXISTS (
           -- Predicates of idx_messages_channel_created_main and idx_messages_conversation_created.
           SELECT 1 FROM public.messages m
            WHERE m.channel_id = v_channel_id
              AND m.thread_id IS NULL AND (m.is_deleted IS NULL OR m.is_deleted = false)
              AND m.created_at > now() - interval '10 minutes'
              AND m.is_system AND m.metadata ->> 'type' = 'message_pinned'
              AND m.metadata ->> 'message_id' = p_message_id::text
           UNION ALL
           SELECT 1 FROM public.messages m
            WHERE m.conversation_id = v_conversation_id
              AND m.thread_id IS NULL AND (m.is_deleted IS NULL OR m.is_deleted = false)
              AND m.created_at > now() - interval '10 minutes'
              AND m.is_system AND m.metadata ->> 'type' = 'message_pinned'
              AND m.metadata ->> 'message_id' = p_message_id::text) THEN
        RETURN true;
    END IF;

    INSERT INTO public.messages (channel_id, conversation_id, content, is_system, metadata)
    VALUES (v_channel_id, v_conversation_id,
            '[{"type": "text", "text": "pinned a message"}]'::jsonb, true,
            jsonb_build_object('type', 'message_pinned', 'actor_id', p_user_id, 'message_id', p_message_id)
            || CASE WHEN v_thread_id IS NULL THEN '{}'::jsonb
                    ELSE jsonb_build_object('thread_id', v_thread_id) END);

    RETURN true;
END;
$$;

-- As 20261110900004; a pin's notice goes to member instances with the member events.
CREATE OR REPLACE FUNCTION public.trigger_queue_channel_message_federation()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_server_id UUID;
    v_server_is_local BOOLEAN;
    v_author_is_local BOOLEAN;
BEGIN
    -- Imported history is never federated. A terminal status keeps the row out of any sweep of pending rows.
    IF public.is_history_import() THEN
        NEW.federation_status := 'skipped';
        RETURN NEW;
    END IF;
    IF NEW.channel_id IS NOT NULL AND NEW.conversation_id IS NULL THEN
        IF NEW.metadata ? 'federated' THEN
            NEW.federation_status := 'skipped';
            RETURN NEW;
        END IF;

        IF NEW.encrypted IS TRUE OR public.channel_messages_encrypted(NEW.channel_id) THEN
            NEW.federation_status := 'skipped';
            RETURN NEW;
        END IF;

        -- A system row has no author. Member events and pins of a local server go out as its Group's
        -- (LIVE_SYSTEM_NOTE_TYPES in federation-backend systemNotes.ts); other notices stay here.
        IF NEW.is_system IS TRUE THEN
            IF COALESCE(NEW.metadata ->> 'type', '') NOT IN ('member_join', 'member_leave', 'member_kick', 'member_ban', 'message_pinned') THEN
                NEW.federation_status := 'skipped';
                RETURN NEW;
            END IF;
        ELSIF NEW.user_id IS NULL THEN
            -- A bot, webhook or bridged message: its server's Group speaks for it (local servers,
            -- below; federation-backend groupAuthor.ts).
            IF NEW.bot_id IS NULL THEN
                NEW.federation_status := 'skipped';
                RETURN NEW;
            END IF;
        ELSE
            SELECT is_local INTO v_author_is_local
            FROM public.profiles
            WHERE id = NEW.user_id;

            IF v_author_is_local IS NOT TRUE THEN
                NEW.federation_status := 'skipped';
                RETURN NEW;
            END IF;
        END IF;

        SELECT c.server_id, s.is_local_server
        INTO v_server_id, v_server_is_local
        FROM public.channels c
        JOIN public.servers s ON c.server_id = s.id
        WHERE c.id = NEW.channel_id;

        IF (NEW.is_system IS TRUE OR NEW.user_id IS NULL) AND v_server_is_local IS NOT TRUE THEN
            NEW.federation_status := 'skipped';
            RETURN NEW;
        END IF;

        NEW.federation_status := 'queued';

        PERFORM public.queue_federation_job(
            'federate-channel-message',
            jsonb_build_object(
                'type', 'create',
                'message_id', NEW.id,
                'channel_id', NEW.channel_id,
                'user_id', NEW.user_id,
                'server_id', v_server_id,
                'server_is_local', COALESCE(v_server_is_local, true),
                'created_at', NEW.created_at
            ),
            5, 5, 900
        );
    END IF;

    RETURN NEW;
END;
$function$;

-- handle_message_federation notifies a conversation of every system row with an actor: a call, a
-- new group. A pin's notice is unread for nobody and notifies nobody.
CREATE OR REPLACE TRIGGER trg_handle_message_federation
    AFTER INSERT ON public.messages
    FOR EACH ROW
    WHEN (NEW.is_system IS NOT TRUE OR NEW.metadata ->> 'type' IS DISTINCT FROM 'message_pinned')
    EXECUTE FUNCTION public.handle_message_federation();
