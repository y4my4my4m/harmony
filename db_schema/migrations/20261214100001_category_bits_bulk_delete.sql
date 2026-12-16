-- Category templates name their permission bits; a large delete of messages costs one counter
-- write per author.
--
--   set_category_permissions      as 20261115900001; each row's allow and deny keep the stored bits
--                                 the save does not name, as keep_unnamed_permission_bits
--                                 (20261203100001) does for role and channel override saves: the
--                                 named bits are the harmony-permission-bits preference of the Prefer
--                                 request header within bits 0 to 32, else bits 0 to 31. In a save without the
--                                 preference MANAGE_THREADS (bit 32) keeps its stored value unless
--                                 the save changes MANAGE_CHANNELS (bit 2) in that mask; then it
--                                 follows MANAGE_CHANNELS. A mask that takes MANAGE_THREADS that way
--                                 clears it from the other: a template row holds no bit in both. An
--                                 allow takes it that way only from a caller who may grant it (the
--                                 owner, ADMINISTRATOR or MANAGE_THREADS); from any other it keeps
--                                 the stored bit.
--   tg_profile_message_counter    DELETE: one UPDATE per author per statement, from the transition
--                                 table, in author order. GREATEST(n - k, 0) equals k single
--                                 decrements floored at 0. trg_profile_message_counter_del is a
--                                 statement trigger. INSERT unchanged.
--   broadcast_message_reaction_event
--                                 as 20261117900002; a reaction deleted with its message
--                                 (reactions_message_id_fkey: the message row is gone) broadcasts
--                                 nothing. The message's own delete, or its thread's, stands for it.
--
-- Thread delete as its owner, supabase/postgres 15.8.1.060, rows committed beforehand: 10,000
-- replies by two authors 1.1 s (3.5 s with a counter write per row); the same with 20,000
-- reactions 1.4 s (7.7 s with a broadcast per reaction too); 5,000 replies by one author 0.6 s
-- (1.4 s).
--
-- Converges by state.

BEGIN;

SET LOCAL lock_timeout = '3s';

CREATE OR REPLACE FUNCTION public.set_category_permissions(p_category_id uuid, p_overrides jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    c_threads CONSTANT bigint := 1::bigint << 32;
    v_me uuid := public.get_current_profile_id();
    v_server uuid;
    v_local boolean;
    v_outranks boolean;
    v_rows jsonb := '[]'::jsonb;
    v_seen text[] := '{}';
    v_el jsonb;
    v_type text;
    v_role uuid;
    v_user uuid;
    v_allow bigint;
    v_deny bigint;
    v_old_allow bigint;
    v_old_deny bigint;
    v_allow_moved boolean;
    v_deny_moved boolean;
    v_grants_threads boolean;
    v_preferred bigint;
    v_named bigint;
    v_key text;
    v_bits bigint;
    v_synced uuid[];
    v_channel uuid;
BEGIN
    IF v_me IS NULL THEN
        RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
    END IF;

    SELECT k.server_id, s.is_local_server INTO v_server, v_local
      FROM public.channel_categories k
      JOIN public.servers s ON s.id = k.server_id
     WHERE k.id = p_category_id;
    IF v_server IS NULL THEN
        RAISE EXCEPTION 'CATEGORY_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF v_local IS FALSE THEN
        RAISE EXCEPTION 'CATEGORY_REMOTE: a remote server''s category takes no permissions here'
            USING ERRCODE = '22023';
    END IF;

    v_outranks := public.caller_outranks_all(v_server);
    IF NOT v_outranks
       AND NOT public.has_permission(v_me, v_server, 'MANAGE_ROLES')
       AND NOT public.has_permission(v_me, v_server, 'MANAGE_CHANNELS') THEN
        RAISE EXCEPTION 'CATEGORY_NOT_MANAGEABLE: MANAGE_CHANNELS or MANAGE_ROLES required'
            USING ERRCODE = '42501';
    END IF;

    IF jsonb_typeof(p_overrides) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'overrides is an array' USING ERRCODE = '22023';
    END IF;

    v_preferred := substring(NULLIF(current_setting('request.headers', true), '')::jsonb ->> 'prefer'
                             FROM '(?:^|[,;[:space:]])harmony-permission-bits=([0-9]{1,18})(?:$|[,;[:space:]])')::bigint;
    v_named := COALESCE(v_preferred, c_threads - 1) & ((c_threads << 1) - 1);

    FOR v_el IN SELECT e.value FROM jsonb_array_elements(p_overrides) e LOOP
        IF jsonb_typeof(v_el) IS DISTINCT FROM 'object' THEN
            RAISE EXCEPTION 'an override is an object' USING ERRCODE = '22023';
        END IF;
        v_type := v_el->>'target_type';
        BEGIN
            v_role := NULLIF(v_el->>'role_id', '')::uuid;
            v_user := NULLIF(v_el->>'user_id', '')::uuid;
            v_allow := COALESCE(NULLIF(v_el->>'allow_permissions', ''), '0')::bigint;
            v_deny := COALESCE(NULLIF(v_el->>'deny_permissions', ''), '0')::bigint;
        EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
            RAISE EXCEPTION 'an override names a uuid target and integer masks' USING ERRCODE = '22023';
        END;

        IF v_type = 'role' THEN
            IF v_role IS NULL OR v_user IS NOT NULL THEN
                RAISE EXCEPTION 'a role override names role_id alone' USING ERRCODE = '22023';
            END IF;
            IF NOT EXISTS (SELECT 1 FROM public.server_roles r
                            WHERE r.id = v_role AND r.server_id = v_server) THEN
                RAISE EXCEPTION 'Role % is not a role of this server', v_role USING ERRCODE = '22023';
            END IF;
            v_key := 'role:' || v_role;
        ELSIF v_type = 'user' THEN
            IF v_user IS NULL OR v_role IS NOT NULL THEN
                RAISE EXCEPTION 'a member override names user_id alone' USING ERRCODE = '22023';
            END IF;
            -- A row of someone who left stays as the template holds it, or changes: the editor sends
            -- the whole template, and dropping it would lift a deny if they came back. Only a new
            -- row needs a member.
            IF NOT EXISTS (SELECT 1 FROM public.user_servers us
                            WHERE us.user_id = v_user AND us.server_id = v_server AND us.status = 'accepted')
               AND NOT EXISTS (SELECT 1 FROM public.servers s WHERE s.id = v_server AND s.owner = v_user)
               AND NOT EXISTS (SELECT 1 FROM public.channel_category_permission_overrides t
                                WHERE t.category_id = p_category_id AND t.user_id = v_user) THEN
                RAISE EXCEPTION 'User % is not a member of this server', v_user USING ERRCODE = '22023';
            END IF;
            v_key := 'user:' || v_user;
        ELSE
            RAISE EXCEPTION 'target_type is role or user' USING ERRCODE = '22023';
        END IF;

        IF v_allow < 0 OR v_deny < 0 OR (v_allow & v_deny) <> 0 THEN
            RAISE EXCEPTION 'allow and deny are non-negative masks with no bit in both' USING ERRCODE = '22023';
        END IF;
        IF v_key = ANY (v_seen) THEN
            RAISE EXCEPTION 'one override per role or member' USING ERRCODE = '22023';
        END IF;
        v_seen := v_seen || v_key;

        -- The stored row gives the bits the save does not name.
        SELECT t.allow_permissions, t.deny_permissions INTO v_old_allow, v_old_deny
          FROM public.channel_category_permission_overrides t
         WHERE t.category_id = p_category_id
           AND t.role_id IS NOT DISTINCT FROM v_role
           AND t.user_id IS NOT DISTINCT FROM v_user;
        v_old_allow := COALESCE(v_old_allow, 0);
        v_old_deny := COALESCE(v_old_deny, 0);
        v_allow_moved := v_preferred IS NULL AND ((v_allow # v_old_allow) & 4) <> 0;
        v_deny_moved := v_preferred IS NULL AND ((v_deny # v_old_deny) & 4) <> 0;
        v_allow := (v_allow & v_named) | (v_old_allow & ~v_named);
        v_deny := (v_deny & v_named) | (v_old_deny & ~v_named);
        IF v_allow_moved THEN
            IF (v_allow & 4) <> 0 AND (v_old_allow & c_threads) = 0 AND v_grants_threads IS NULL THEN
                v_grants_threads := v_outranks
                    OR (SELECT COALESCE((p ->> 'ADMINISTRATOR')::boolean, false)
                               OR COALESCE((p ->> 'MANAGE_THREADS')::boolean, false)
                          FROM public.get_user_permissions(v_me, v_server) p);
            END IF;
            v_allow := (v_allow & ~c_threads)
                       | CASE WHEN (v_old_allow & c_threads) <> 0 OR v_grants_threads IS NOT FALSE
                              THEN (v_allow & 4) << 30 ELSE 0 END;
            v_deny := v_deny & ~(v_allow & c_threads);
        END IF;
        IF v_deny_moved THEN
            v_deny := (v_deny & ~c_threads) | ((v_deny & 4) << 30);
            v_allow := v_allow & ~(v_deny & c_threads);
        END IF;
        CONTINUE WHEN v_allow = 0 AND v_deny = 0;

        v_rows := v_rows || jsonb_build_object(
            'target_type', v_type, 'role_id', v_role, 'user_id', v_user,
            'allow_permissions', v_allow, 'deny_permissions', v_deny);
    END LOOP;

    -- Allowed bits new to the template, against the caller's server permissions.
    IF NOT v_outranks THEN
        SELECT COALESCE(bit_or(x.allow_permissions & ~COALESCE(t.allow_permissions, 0)), 0) INTO v_bits
          FROM jsonb_to_recordset(v_rows) AS x(role_id uuid, user_id uuid, allow_permissions bigint)
          LEFT JOIN public.channel_category_permission_overrides t
            ON t.category_id = p_category_id
           AND t.role_id IS NOT DISTINCT FROM x.role_id
           AND t.user_id IS NOT DISTINCT FROM x.user_id;
        PERFORM public.assert_grantable_bits(public.get_user_permissions(v_me, v_server), v_bits);
    END IF;

    SELECT COALESCE(array_agg(c.id ORDER BY c."order", c.id), '{}'::uuid[]) INTO v_synced
      FROM public.channels c
     WHERE c.category = p_category_id
       AND public.channel_permissions_synced(c.id) IS TRUE;

    FOREACH v_channel IN ARRAY v_synced LOOP
        PERFORM public.assert_category_template_writable(v_channel, p_category_id, v_rows);
    END LOOP;

    DELETE FROM public.channel_category_permission_overrides t
     WHERE t.category_id = p_category_id
       AND NOT EXISTS (
            SELECT 1 FROM jsonb_to_recordset(v_rows) AS x(role_id uuid, user_id uuid)
             WHERE x.role_id IS NOT DISTINCT FROM t.role_id
               AND x.user_id IS NOT DISTINCT FROM t.user_id);

    UPDATE public.channel_category_permission_overrides t
       SET allow_permissions = x.allow_permissions,
           deny_permissions = x.deny_permissions,
           updated_at = now()
      FROM jsonb_to_recordset(v_rows) AS x(role_id uuid, user_id uuid, allow_permissions bigint, deny_permissions bigint)
     WHERE t.category_id = p_category_id
       AND x.role_id IS NOT DISTINCT FROM t.role_id
       AND x.user_id IS NOT DISTINCT FROM t.user_id
       AND (t.allow_permissions, t.deny_permissions) IS DISTINCT FROM (x.allow_permissions, x.deny_permissions);

    INSERT INTO public.channel_category_permission_overrides
           (category_id, target_type, role_id, user_id, allow_permissions, deny_permissions)
    SELECT p_category_id, x.target_type, x.role_id, x.user_id, x.allow_permissions, x.deny_permissions
      FROM jsonb_to_recordset(v_rows)
           AS x(target_type text, role_id uuid, user_id uuid, allow_permissions bigint, deny_permissions bigint)
     WHERE NOT EXISTS (
            SELECT 1 FROM public.channel_category_permission_overrides t
             WHERE t.category_id = p_category_id
               AND t.role_id IS NOT DISTINCT FROM x.role_id
               AND t.user_id IS NOT DISTINCT FROM x.user_id);

    FOREACH v_channel IN ARRAY v_synced LOOP
        PERFORM public.apply_category_permissions(v_channel, p_category_id);
    END LOOP;

    RETURN jsonb_build_object('category_id', p_category_id, 'synced_channel_ids', to_jsonb(v_synced));
END;
$$;


CREATE OR REPLACE FUNCTION public.tg_profile_message_counter()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_author uuid;
    v_count bigint;
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.user_id IS NOT NULL THEN
            UPDATE public.profiles
               SET message_count = message_count + 1
             WHERE id = NEW.user_id;
        END IF;
        RETURN NEW;
    ELSIF TG_OP = 'DELETE' THEN
        -- Author order: two statements deleting messages of the same authors lock their
        -- profiles in one order.
        FOR v_author, v_count IN
            SELECT o.user_id, count(*) FROM old_rows o
             WHERE o.user_id IS NOT NULL
             GROUP BY o.user_id
             ORDER BY o.user_id
        LOOP
            UPDATE public.profiles
               SET message_count = GREATEST(message_count - v_count, 0)
             WHERE id = v_author;
        END LOOP;
        RETURN NULL;
    END IF;
    RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER trg_profile_message_counter_del
    AFTER DELETE ON public.messages
    REFERENCING OLD TABLE AS old_rows
    FOR EACH STATEMENT EXECUTE FUNCTION public.tg_profile_message_counter();


CREATE OR REPLACE FUNCTION public.broadcast_message_reaction_event()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rec             record;
  v_channel_id      uuid;
  v_conversation_id uuid;
  v_topic           text;
  v_actor           record;
  v_emoji_name      text;
  v_emoji_url       text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_rec := OLD;
    IF NOT EXISTS (SELECT 1 FROM public.messages m WHERE m.id = OLD.message_id) THEN
      RETURN OLD;
    END IF;
  ELSE
    v_rec := NEW;
  END IF;

  v_channel_id := v_rec.channel_id;
  v_conversation_id := v_rec.conversation_id;

  IF v_channel_id IS NULL AND v_conversation_id IS NULL THEN
    SELECT channel_id, conversation_id
      INTO v_channel_id, v_conversation_id
    FROM public.messages WHERE id = v_rec.message_id;
  END IF;

  IF v_conversation_id IS NOT NULL THEN
    v_topic := 'dm-conversation-' || v_conversation_id::text;
  ELSIF v_channel_id IS NOT NULL THEN
    v_topic := 'channel-messages-' || v_channel_id::text;
  ELSE
    RETURN COALESCE(NEW, OLD);
  END IF;

  SELECT username, display_name, avatar_url
    INTO v_actor
  FROM public.profiles WHERE id = v_rec.user_id;

  -- Custom emoji name/url so a new chip renders correctly even when the
  -- receiver hasn't cached this emoji (e.g. cross-server / federated / bridged).
  IF v_rec.emoji_id IS NOT NULL THEN
    SELECT name, url INTO v_emoji_name, v_emoji_url
    FROM public.emojis WHERE id = v_rec.emoji_id;
  ELSE
    v_emoji_name := COALESCE(v_rec.metadata->>'remote_emoji_name', v_rec.custom_emoji_content);
    v_emoji_url := v_rec.metadata->>'remote_emoji_url';
  END IF;

  PERFORM realtime.send(
    jsonb_build_object(
      'type',                 'reaction:' || lower(TG_OP),
      'op',                   TG_OP,
      'reaction_id',          v_rec.id,
      'message_id',           v_rec.message_id,
      'emoji_id',             v_rec.emoji_id,
      'emoji_name',           v_emoji_name,
      'emoji_url',            v_emoji_url,
      'custom_emoji_content', v_rec.custom_emoji_content,
      'user_id',              v_rec.user_id,
      'bot_id',               v_rec.bot_id,
      'metadata',             COALESCE(v_rec.metadata, '{}'::jsonb),
      'username',             COALESCE(
                                v_rec.metadata->'discord_user'->>'username',
                                v_rec.metadata->'matrix_user'->>'username',
                                v_actor.username
                              ),
      'display_name',         COALESCE(
                                v_rec.metadata->'discord_user'->>'display_name',
                                v_rec.metadata->'discord_user'->>'username',
                                v_rec.metadata->'matrix_user'->>'display_name',
                                v_rec.metadata->'matrix_user'->>'username',
                                v_actor.display_name
                              ),
      'avatar_url',           COALESCE(
                                v_rec.metadata->'discord_user'->>'avatar_url',
                                v_rec.metadata->'matrix_user'->>'avatar_url',
                                v_actor.avatar_url
                              )
    ),
    'reaction_event',
    v_topic,
    true
  );

  RETURN COALESCE(NEW, OLD);
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'broadcast_message_reaction_event failed: %', SQLERRM;
  RETURN COALESCE(NEW, OLD);
END;
$$;

COMMIT;
