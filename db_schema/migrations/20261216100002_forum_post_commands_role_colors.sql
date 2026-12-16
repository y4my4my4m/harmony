-- Bot commands in forum posts; role colours are hex.
--
--   bot_command_caller_state    as 20261110400001_bot_slash_commands.sql; a forum (type 15) takes
--                               commands in its posts: p_thread_id names a thread of the forum. The
--                               forum itself (no p_thread_id) stays refused, as it takes no
--                               top-level message (refuse_forum_top_level_message).
--   server_role_color_checked   BEFORE INSERT OR UPDATE OF color on server_roles: a colour that
--                               changes to anything but #rgb, #rrggbb or #rrggbbaa is refused to a
--                               client (22023) and stored as NULL for every other writer
--                               (federation, imports, the bot gateway). Rows stored before stay as
--                               they are; an update that leaves the colour as it is passes.
--
-- Converges by state: rerunning changes nothing.

BEGIN;

SET LOCAL lock_timeout = '3s';

-- The caller's standing for commands in a channel or thread. o_error is the refusal code, NULL
-- when every member check passes; o_mask holds get_user_permissions in the channel.
CREATE OR REPLACE FUNCTION public.bot_command_caller_state(
    p_user_id uuid, p_channel_id uuid, p_thread_id uuid,
    OUT o_error text, OUT o_server_id uuid, OUT o_mask bigint, OUT o_slowmode integer)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_bits text[] := public.permission_bit_names();
    v_type smallint;
    v_local boolean;
    v_owner uuid;
    v_perms jsonb;
    v_thread_channel uuid;
    v_locked boolean;
    v_i integer;
BEGIN
    o_mask := 0;
    SELECT c.server_id, c.type, COALESCE(c.slowmode_seconds, 0), s.is_local_server, s.owner
      INTO o_server_id, v_type, o_slowmode, v_local, v_owner
      FROM public.channels c
      JOIN public.servers s ON s.id = c.server_id
     WHERE c.id = p_channel_id;
    IF NOT FOUND OR NOT (v_type = 0 OR (v_type = 15 AND p_thread_id IS NOT NULL)) THEN
        o_error := 'BOT_COMMAND_UNAVAILABLE';
        RETURN;
    END IF;

    IF p_user_id IS NULL
       OR (v_owner IS DISTINCT FROM p_user_id AND NOT EXISTS (
               SELECT 1 FROM public.user_servers us
                WHERE us.user_id = p_user_id AND us.server_id = o_server_id AND us.status = 'accepted')) THEN
        o_error := 'BOT_COMMAND_FORBIDDEN';
        RETURN;
    END IF;

    v_perms := public.get_user_permissions(p_user_id, o_server_id, p_channel_id);
    FOR v_i IN 1..array_length(v_bits, 1) LOOP
        IF v_perms -> v_bits[v_i] = 'true'::jsonb THEN
            o_mask := o_mask | (1::bigint << (v_i - 1));
        END IF;
    END LOOP;

    IF v_perms -> 'VIEW_CHANNEL' IS DISTINCT FROM 'true'::jsonb THEN
        o_error := 'BOT_COMMAND_FORBIDDEN';
        RETURN;
    END IF;
    IF v_local IS NOT TRUE OR public.channel_messages_encrypted(p_channel_id) THEN
        o_error := 'BOT_COMMAND_UNAVAILABLE';
        RETURN;
    END IF;

    IF p_thread_id IS NOT NULL THEN
        SELECT t.channel_id, t.locked INTO v_thread_channel, v_locked
          FROM public.threads t WHERE t.id = p_thread_id;
        IF v_thread_channel IS DISTINCT FROM p_channel_id THEN
            o_error := 'BOT_COMMAND_UNAVAILABLE';
            RETURN;
        END IF;
        IF v_locked IS TRUE THEN
            o_error := 'BOT_COMMAND_THREAD_LOCKED';
            RETURN;
        END IF;
        IF v_perms -> 'SEND_MESSAGES_IN_THREADS' IS DISTINCT FROM 'true'::jsonb THEN
            o_error := 'BOT_COMMAND_FORBIDDEN';
            RETURN;
        END IF;
    ELSIF v_perms -> 'SEND_MESSAGES' IS DISTINCT FROM 'true'::jsonb THEN
        o_error := 'BOT_COMMAND_FORBIDDEN';
        RETURN;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.bot_command_caller_state(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- A colour reaches CSS on every viewer (role chips, mention pills, settings dots); url() and
-- image functions there load a resource.
CREATE OR REPLACE FUNCTION public.server_role_color_checked()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.color IS NULL OR NEW.color ~ '^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$' THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.color IS NOT DISTINCT FROM OLD.color THEN
        RETURN NEW;
    END IF;
    IF current_user IN ('authenticated', 'anon') THEN
        RAISE EXCEPTION 'a role colour is #rgb, #rrggbb or #rrggbbaa' USING ERRCODE = '22023';
    END IF;
    NEW.color := NULL;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.server_role_color_checked() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS a_server_roles_color_checked ON public.server_roles;
CREATE TRIGGER a_server_roles_color_checked
    BEFORE INSERT OR UPDATE OF color ON public.server_roles
    FOR EACH ROW EXECUTE FUNCTION public.server_role_color_checked();

COMMIT;
