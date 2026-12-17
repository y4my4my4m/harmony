-- @here counts a member's devices live as presence_state does (20261205200001): 150 s after the
-- last heartbeat, 390 s while idle.
--
-- handle_role_mention_notifications, 20261110900004 with that window.
--
-- drive_owner_json, 20261027100001 with is_local, and for a profile with is_local false only its
-- federation_metadata.display_name_emojis: its shortcodes name its own instance's emoji, never a
-- public.emojis row of this instance. Clients before 1.9.10 ignore is_local.
--
-- Converges by state.

BEGIN;

CREATE OR REPLACE FUNCTION public.handle_role_mention_notifications()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_server_id uuid;
    v_channel_name text;
    v_server_name text;
    v_sender_profile profiles%ROWTYPE;
    v_sender_json jsonb;
    v_can_mention_all boolean;
    v_everyone boolean;
    v_here boolean;
    v_here_ids uuid[] := '{}';
    v_direct_ids uuid[];
    v_roles uuid[];
    v_data jsonb;
    content_preview text;
BEGIN
    IF public.is_history_import() THEN
        RETURN NEW;
    END IF;
    IF NEW.channel_id IS NULL OR NEW.is_system THEN
        RETURN NEW;
    END IF;

    SELECT c.server_id, c.name INTO v_server_id, v_channel_name
    FROM channels c WHERE c.id = NEW.channel_id;
    IF v_server_id IS NULL THEN RETURN NEW; END IF;

    IF jsonb_typeof(NEW.content) != 'array' THEN RETURN NEW; END IF;

    IF NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(NEW.content) elem
        WHERE elem->>'type' = 'role_mention'
    ) THEN
        RETURN NEW;
    END IF;

    IF NEW.bot_id IS NOT NULL THEN
        v_can_mention_all := check_bot_permission(NEW.bot_id, v_server_id, 'mention_everyone');
    ELSIF NEW.user_id IS NOT NULL THEN
        v_can_mention_all := has_permission(NEW.user_id, v_server_id, 'MENTION_EVERYONE', NEW.channel_id);
    ELSE
        RETURN NEW;
    END IF;

    -- @everyone (the is_default role) needs MENTION_EVERYONE; another role needs to be
    -- mentionable or MENTION_EVERYONE.
    SELECT bool_or(r.is_default), array_agg(r.id) FILTER (WHERE NOT r.is_default)
      INTO v_everyone, v_roles
      FROM server_roles r
     WHERE r.server_id = v_server_id
       AND r.id IN (SELECT (elem->>'roleId')::uuid
                      FROM jsonb_array_elements(NEW.content) elem
                     WHERE elem->>'type' = 'role_mention'
                       AND elem->>'roleId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
       AND CASE WHEN r.is_default THEN v_can_mention_all
                ELSE COALESCE(r.mentionable, true) OR v_can_mention_all END;

    v_everyone := COALESCE(v_everyone, false);
    -- @here needs MENTION_EVERYONE.
    v_here := COALESCE(v_can_mention_all, false) AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(NEW.content) elem
         WHERE elem->>'type' = 'role_mention' AND elem->>'roleId' = 'here');
    IF NOT v_everyone AND NOT v_here AND v_roles IS NULL THEN
        RETURN NEW;
    END IF;

    SELECT s.name INTO v_server_name FROM servers s WHERE s.id = v_server_id;

    SELECT * INTO v_sender_profile FROM profiles WHERE id = NEW.user_id;

    v_sender_json := message_notification_sender_json(
        NEW.user_id, NEW.bot_id, NEW.metadata, v_sender_profile
    );

    content_preview := LEFT(
        (SELECT string_agg(elem->>'text', ' ')
         FROM jsonb_array_elements(NEW.content) elem
         WHERE elem->>'type' = 'text'), 100);

    v_data := jsonb_build_object(
        'sender', v_sender_json,
        'message', jsonb_build_object('id', NEW.id, 'content_preview', content_preview),
        'location', jsonb_build_object(
            'server_id', v_server_id::text,
            'server_name', v_server_name,
            'channel_id', NEW.channel_id::text,
            'channel_name', v_channel_name
        ),
        'message_id', NEW.id,
        'mentioned_by', NEW.user_id,
        'sender_username', COALESCE(v_sender_json->>'username', v_sender_profile.username),
        'sender_display_name', COALESCE(
            v_sender_json->>'display_name',
            v_sender_profile.display_name
        ),
        'server_id', v_server_id::text,
        'server_name', v_server_name,
        'channel_id', NEW.channel_id::text,
        'channel_name', v_channel_name,
        'preview', content_preview,
        'is_role_mention', true
    );

    -- Members a direct mention of this message already notified (trg_handle_message_federation
    -- fires first) get no second notification from @everyone, @here or a role.
    v_direct_ids := ARRAY(
        SELECT n.user_id FROM notifications n
         WHERE n.created_at = now() AND n.type = 'mention'
           AND n.data->>'message_id' = NEW.id::text);

    -- Suppressing members are left out here; send_notification applies the same flags.
    IF v_everyone THEN
        PERFORM send_notification(
            'mention',
            ARRAY(SELECT us.user_id FROM user_servers us
                    LEFT JOIN notification_servers ns
                      ON ns.user_id = us.user_id AND ns.server_id = us.server_id
                   WHERE us.server_id = v_server_id
                     AND us.status = 'accepted'
                     AND us.user_id IS DISTINCT FROM NEW.user_id
                     AND NOT COALESCE(ns.suppress_everyone, false)
                     AND us.user_id <> ALL (v_direct_ids)),
            v_data || jsonb_build_object('is_everyone', true),
            v_server_id, NEW.channel_id, NULL, NEW.user_id, 'normal'
        );
    END IF;

    -- Online members; members a mention of this message reached are left out.
    IF v_here AND NOT v_everyone THEN
        v_here_ids := ARRAY(
            SELECT us.user_id FROM user_servers us
              JOIN user_presence up ON up.profile_id = us.user_id
              LEFT JOIN notification_servers ns
                ON ns.user_id = us.user_id AND ns.server_id = us.server_id
             WHERE us.server_id = v_server_id
               AND us.status = 'accepted'
               AND us.user_id IS DISTINCT FROM NEW.user_id
               AND up.status IN (1, 2, 3)
               AND NOT COALESCE(ns.suppress_everyone, false)
               AND EXISTS (SELECT 1 FROM presence_devices d
                            WHERE d.profile_id = us.user_id
                              AND d.last_seen_at > now() - CASE WHEN d.idle THEN interval '390 seconds'
                                                                ELSE interval '150 seconds' END)
            EXCEPT
            SELECT unnest(v_direct_ids));
        PERFORM send_notification(
            'mention',
            v_here_ids,
            v_data || jsonb_build_object('is_everyone', true, 'is_here', true),
            v_server_id, NEW.channel_id, NULL, NEW.user_id, 'normal'
        );
    END IF;

    -- Holders @everyone or @here reached are left out.
    IF v_roles IS NOT NULL THEN
        PERFORM send_notification(
            'mention',
            ARRAY(SELECT DISTINCT ur.user_id FROM user_roles ur
                    LEFT JOIN notification_servers ns
                      ON ns.user_id = ur.user_id AND ns.server_id = ur.server_id
                   WHERE ur.server_id = v_server_id
                     AND ur.role_id = ANY (v_roles)
                     AND ur.user_id IS DISTINCT FROM NEW.user_id
                     AND NOT COALESCE(ns.suppress_roles, false)
                     AND (NOT v_everyone OR COALESCE(ns.suppress_everyone, false))
                     AND ur.user_id <> ALL (v_here_ids)
                     AND ur.user_id <> ALL (v_direct_ids)),
            v_data,
            v_server_id, NEW.channel_id, NULL, NEW.user_id, 'normal'
        );
    END IF;

    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.drive_owner_json(p_profile uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_profile public.profiles;
    v_meta jsonb := '{}'::jsonb;
    v_emojis jsonb := '[]'::jsonb;
    v_pinned text[] := ARRAY[]::text[];
    v_code text;
    v_base text;
    v_offset integer;
    v_url text;
    e jsonb;
BEGIN
    SELECT p.* INTO v_profile FROM public.profiles p WHERE p.id = p_profile;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    IF jsonb_typeof(v_profile.federation_metadata) = 'object' THEN
        v_meta := v_profile.federation_metadata;
    ELSIF jsonb_typeof(v_profile.federation_metadata) = 'string' THEN
        -- Rows written as a JSON-encoded string by older federation code.
        BEGIN
            v_meta := (v_profile.federation_metadata #>> '{}')::jsonb;
            IF jsonb_typeof(v_meta) IS DISTINCT FROM 'object' THEN
                v_meta := '{}'::jsonb;
            END IF;
        EXCEPTION WHEN invalid_text_representation THEN
            v_meta := '{}'::jsonb;
        END;
    END IF;

    IF jsonb_typeof(v_meta -> 'display_name_emojis') = 'array' THEN
        FOR e IN SELECT x FROM jsonb_array_elements(v_meta -> 'display_name_emojis') x LOOP
            CONTINUE WHEN jsonb_typeof(e) IS DISTINCT FROM 'object';
            v_code := replace(coalesce(e ->> 'name', ''), ':', '');
            v_url := e ->> 'url';
            CONTINUE WHEN v_code = '' OR coalesce(v_url, '') = '' OR v_code = ANY (v_pinned);
            v_pinned := v_pinned || v_code;
            v_emojis := v_emojis || jsonb_build_array(jsonb_build_object('name', v_code, 'url', v_url));
        END LOOP;
    END IF;

    -- A pinned emoji covers its name and name~N: resolveDisplayNameParts looks up the token,
    -- then its base name. A remote profile's shortcodes name its own instance's emoji.
    IF v_profile.display_name IS NOT NULL AND v_profile.is_local IS NOT FALSE THEN
        FOR v_code IN
            SELECT r.match[1]
              FROM regexp_matches(v_profile.display_name, ':([a-zA-Z0-9_+~-]+):', 'g') WITH ORDINALITY AS r(match, at)
             GROUP BY r.match[1]
             ORDER BY min(r.at)
        LOOP
            v_base := coalesce(substring(v_code FROM '^(.+)~\d+$'), v_code);
            CONTINUE WHEN v_code = ANY (v_pinned) OR v_base = ANY (v_pinned);
            -- Six digits at most: a longer suffix overflows integer and would fail every card.
            v_offset := coalesce(substring(v_code FROM '~(\d{1,6})$')::integer, 0);
            SELECT em.url INTO v_url
              FROM (SELECT em.url, row_number() OVER (ORDER BY em.server_id, em.id) - 1 AS n
                      FROM public.emojis em WHERE em.name = v_base) em
             ORDER BY (em.n = v_offset) DESC, em.n
             LIMIT 1;
            CONTINUE WHEN coalesce(v_url, '') = '';
            v_emojis := v_emojis || jsonb_build_array(jsonb_build_object('name', v_code, 'url', v_url));
        END LOOP;
    END IF;

    RETURN jsonb_build_object(
        'id', v_profile.id, 'username', v_profile.username, 'display_name', v_profile.display_name,
        'avatar_url', v_profile.avatar_url, 'domain', v_profile.domain,
        'is_local', v_profile.is_local IS NOT FALSE, 'emojis', v_emojis);
END;
$$;

COMMIT;
