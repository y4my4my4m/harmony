-- Matrix room claims: a room id a bridge binds without proof keeps it from no other bridge.
--
-- Under 20261126100001 the first bridge to bind a room had it: bridge_channels_bound_room_key held one
-- bound channel per room, and only a code posted in the room (20261126100004) moved it. A manager of
-- any server could pair and bind the id of a room they have no say in, a self-run bridge or custom
-- bot could bind any id it reported, and every self-run, hosted and custom-bot bridge of other
-- servers was then refused that room.
--
-- A bind without proof is the bridge's own: other bridges, of this server or another, may bind the
-- same room to their channels. Each bridge's account reaches only the rooms Matrix lets it into, and
-- each relays through its own account and ghosts, so two bridges in one room do not echo each other.
-- A room linked by a code (room_proof 'code'), posted by someone who may change the room's settings,
-- is that channel's alone on the instance: the link unbinds every other pair of the room, as before,
-- and no bridge binds it while the link stands.
--
--   bridge_channels_bound_room_key     dropped
--   bridge_channels_linked_room_key    unique (room_id) where room_bound and room_proof is not null
--   bridge_channels_channel_room_key   unique (channel_id, room_id) where room_bound: two bridges
--                                      relaying one channel to one room would relay each other's
--                                      messages back
--   bridge_channels_bound_room_idx     (room_id) where room_bound
--   matrix_bridge_pair                 as 20261126100001_matrix_bridges.sql; 23505 for a room linked
--                                      by a code elsewhere, one the bridge pairs with another channel,
--                                      or one another bridge binds to this channel
--   matrix_bridge_bind_room            as 20261126100001_matrix_bridges.sql; 23505 for the same three
--   matrix_bridge_link_room            as 20261126100004_matrix_bridge_instance.sql; locks every
--                                      bridge that binds the room, several now
--
-- Converges by state: rerunning changes nothing.

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE UNIQUE INDEX IF NOT EXISTS bridge_channels_linked_room_key
    ON public.bridge_channels (room_id) WHERE room_bound AND room_proof IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS bridge_channels_channel_room_key
    ON public.bridge_channels (channel_id, room_id) WHERE room_bound;
CREATE INDEX IF NOT EXISTS bridge_channels_bound_room_idx
    ON public.bridge_channels (room_id) WHERE room_bound;
DROP INDEX IF EXISTS public.bridge_channels_bound_room_key;

-- p_room: '!id' or '#alias:server'. Pairs the channel, or changes its pair. A pair whose room
-- changes is unbound and loses its state; one kept by its alias keeps the room the bridge bound.
CREATE OR REPLACE FUNCTION public.matrix_bridge_pair(
    p_bridge_id uuid,
    p_channel_id uuid,
    p_room text,
    p_direction text DEFAULT 'both',
    p_sender_mode text DEFAULT 'ghost')
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_bridge public.matrix_bridges := public.matrix_bridge_for_manager(p_bridge_id);
    v_caller uuid := public.get_current_profile_id();
    v_room text := btrim(COALESCE(p_room, ''), E' \t\r\n');
    v_direction text := COALESCE(NULLIF(btrim(p_direction), ''), 'both');
    v_mode text := COALESCE(NULLIF(btrim(p_sender_mode), ''), 'ghost');
    v_bot uuid := v_bridge.bot_id;
    v_room_id text;
    v_alias text;
    v_same boolean;
    v_row public.bridge_channels;
BEGIN
    PERFORM public.matrix_bridge_check_pair(v_bridge.server_id, p_channel_id, v_caller, v_direction, v_mode);
    IF char_length(v_room) BETWEEN 2 AND 255 AND v_room ~ '^![^[:space:][:cntrl:]/]+$' THEN
        v_room_id := v_room;
    ELSIF char_length(v_room) <= 255 AND v_room ~ '^#[^:[:space:][:cntrl:]]+:[^[:space:][:cntrl:]]+$' THEN
        v_alias := v_room;
    ELSE
        RAISE EXCEPTION 'room must be a Matrix room id (!id) or alias (#name:server)' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_row FROM public.bridge_channels bc
     WHERE bc.bot_id = v_bot AND bc.channel_id = p_channel_id
       FOR UPDATE;
    IF v_bridge.mode = 'instance' AND v_row.room_id IS DISTINCT FROM v_room THEN
        RAISE EXCEPTION 'A room of this instance''s Matrix bridge is linked by a code posted in it' USING ERRCODE = '22023';
    END IF;
    IF v_alias IS NOT NULL AND v_row.room_alias = v_alias THEN
        v_room_id := v_row.room_id;
    END IF;

    IF v_bot IS NULL THEN
        v_bot := public.matrix_bridge_provision_bot(v_bridge.id, v_caller);
    END IF;

    IF EXISTS (SELECT 1 FROM public.bridge_channels bc
                WHERE bc.room_id = v_room_id
                  AND (bc.bot_id = v_bot
                       OR bc.room_bound AND (bc.room_proof IS NOT NULL OR bc.channel_id = p_channel_id))
                  AND (bc.bot_id, bc.channel_id) IS DISTINCT FROM (v_bot, p_channel_id))
       OR EXISTS (SELECT 1 FROM public.bridge_channels bc
                   WHERE bc.bot_id = v_bot AND bc.room_alias = v_alias
                     AND bc.channel_id <> p_channel_id) THEN
        RAISE EXCEPTION 'The Matrix room is paired with another channel' USING ERRCODE = '23505';
    END IF;

    v_same := (v_row.room_id, v_row.room_alias) IS NOT DISTINCT FROM (v_room_id, v_alias);
    INSERT INTO public.bridge_channels AS bc
        (bot_id, channel_id, platform, room_id, room_bound, room_alias, direction, sender_mode, sender_mode_set_by_manager)
    VALUES (v_bot, p_channel_id, 'matrix', v_room_id, false, v_alias, v_direction, v_mode, true)
    ON CONFLICT (bot_id, channel_id) DO UPDATE
       SET room_id = EXCLUDED.room_id,
           room_bound = bc.room_bound AND bc.room_id IS NOT DISTINCT FROM EXCLUDED.room_id,
           room_proof = CASE WHEN bc.room_id IS NOT DISTINCT FROM EXCLUDED.room_id THEN bc.room_proof END,
           room_alias = EXCLUDED.room_alias,
           direction = EXCLUDED.direction,
           sender_mode = EXCLUDED.sender_mode,
           sender_mode_set_by_manager = true,
           state = CASE WHEN v_same THEN bc.state END,
           state_error = CASE WHEN v_same THEN bc.state_error END;

    PERFORM public.matrix_bridge_install_bot(v_bot, v_bridge.server_id, v_caller);
    RETURN public.matrix_bridge_json(v_bridge.id);
END;
$$;

CREATE OR REPLACE FUNCTION public.matrix_bridge_bind_room(
    p_bot_id uuid, p_channel_id uuid, p_room_id text, p_initial_sender_mode text DEFAULT 'relay',
    p_room_alias text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_mode text;
    v_binding public.bridge_channels;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('matrix_room:' || p_room_id, 0));
    SELECT b.mode INTO v_mode FROM public.matrix_bridges b WHERE b.bot_id = p_bot_id FOR UPDATE;
    SELECT * INTO v_binding FROM public.bridge_channels bc
     WHERE bc.bot_id = p_bot_id AND bc.channel_id = p_channel_id
       FOR UPDATE;
    IF NOT FOUND OR public.bridge_channel_platform(p_bot_id, p_channel_id) IS DISTINCT FROM 'matrix' THEN
        RAISE EXCEPTION 'Active Matrix binding required' USING ERRCODE = '42501';
    END IF;
    IF p_room_id IS NULL OR char_length(p_room_id) NOT BETWEEN 2 AND 255
       OR p_room_id !~ '^![^[:space:][:cntrl:]/]+$'
       OR p_initial_sender_mode IS NULL OR p_initial_sender_mode NOT IN ('ghost', 'relay') THEN
        RAISE EXCEPTION 'Invalid Matrix room id or sender mode' USING ERRCODE = '22023';
    END IF;
    IF v_binding.room_id IS NOT NULL AND v_binding.room_id <> p_room_id THEN
        RAISE EXCEPTION 'Remove the binding before assigning another Matrix room' USING ERRCODE = '22023';
    END IF;
    IF v_binding.room_id IS NULL OR NOT v_binding.room_bound THEN
        IF v_binding.room_id IS NULL AND v_binding.room_alias IS DISTINCT FROM p_room_alias THEN
            RAISE EXCEPTION 'The pair names another Matrix room' USING ERRCODE = '22023';
        END IF;
        IF v_mode = 'instance'
           OR EXISTS (SELECT 1 FROM public.bridge_channels bc
                       WHERE bc.room_id = p_room_id
                         AND (bc.bot_id = p_bot_id OR bc.room_bound AND bc.room_proof IS NOT NULL)
                         AND (bc.bot_id, bc.channel_id) IS DISTINCT FROM (p_bot_id, p_channel_id)) THEN
            RAISE EXCEPTION 'The Matrix room is bound to another channel' USING ERRCODE = '23505';
        END IF;
        IF EXISTS (SELECT 1 FROM public.bridge_channels bc
                    WHERE bc.room_id = p_room_id AND bc.channel_id = p_channel_id AND bc.room_bound
                      AND bc.bot_id <> p_bot_id) THEN
            RAISE EXCEPTION 'Another bridge relays the channel to this Matrix room' USING ERRCODE = '23505';
        END IF;
        UPDATE public.bridge_channels bc
           SET room_id = p_room_id,
               room_bound = true,
               sender_mode = CASE WHEN bc.sender_mode_set_by_manager THEN bc.sender_mode ELSE p_initial_sender_mode END
         WHERE bc.bot_id = p_bot_id AND bc.channel_id = p_channel_id
        RETURNING * INTO v_binding;
    END IF;
    RETURN jsonb_build_object('room_id', v_binding.room_id, 'sender_mode', v_binding.sender_mode);
END;
$$;

-- {bridge_id, server_name, channel_id, channel_name}; NULL for a malformed, unknown, used or expired
-- code, one whose issuer no longer manages the server or sees the channel, and while instance mode is
-- off. One answer for every failure. 55000 channel_encrypted keeps the code.
--
-- The code of one channel links that channel alone. Every pair of another bridge bound to the room is
-- unbound with the error room_in_use, for the code was posted by someone with power in the room after
-- it. A pair of the same bridge with the room, or the channel, is replaced.
--
-- Locks: the room (as matrix_bridge_bind_room), then the bridges in id order.
CREATE OR REPLACE FUNCTION public.matrix_bridge_link_room(p_code text, p_room_id text, p_sender text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_code text := public.matrix_bridge_normalize_code(p_code, 'ML');
    v_hash text := public.matrix_bridge_code_hash(COALESCE(v_code, ''));
    v_bridge_id uuid;
    v_bridge public.matrix_bridges;
    v_link public.matrix_bridge_room_codes;
    v_bot uuid;
BEGIN
    IF p_room_id IS NULL OR char_length(p_room_id) NOT BETWEEN 2 AND 255 OR p_room_id !~ '^![^[:space:][:cntrl:]/]+$'
       OR p_sender IS NULL OR char_length(p_sender) > 255 OR p_sender !~ '^@[^:[:space:][:cntrl:]]+:[^[:space:][:cntrl:]]+$' THEN
        RAISE EXCEPTION 'Invalid Matrix room or user id' USING ERRCODE = '22023';
    END IF;
    IF v_code IS NULL OR NOT public.matrix_bridge_instance_enabled() OR NOT public.matrix_bridge_instance_configured() THEN
        RETURN NULL;
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('matrix_room:' || p_room_id, 0));
    SELECT c.bridge_id INTO v_bridge_id FROM public.matrix_bridge_room_codes c WHERE c.code_hash = v_hash;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    PERFORM 1
       FROM public.matrix_bridges b
      WHERE b.id = v_bridge_id
         OR b.bot_id IN (SELECT bc.bot_id FROM public.bridge_channels bc WHERE bc.room_id = p_room_id AND bc.room_bound)
      ORDER BY b.id
        FOR UPDATE;
    SELECT * INTO v_bridge FROM public.matrix_bridges b WHERE b.id = v_bridge_id AND b.mode = 'instance';
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    UPDATE public.matrix_bridge_room_codes
       SET used_at = now(), used_by = p_sender
     WHERE code_hash = v_hash
       AND used_at IS NULL
       AND expires_at > now()
    RETURNING * INTO v_link;
    IF NOT FOUND
       OR NOT public.matrix_bridge_managed_by(v_link.created_by, v_bridge.server_id)
       OR NOT public.can_view_channel(v_link.created_by, v_link.channel_id) THEN
        RETURN NULL;
    END IF;
    IF public.channel_messages_encrypted(v_link.channel_id) THEN
        RAISE EXCEPTION 'channel_encrypted' USING ERRCODE = '55000';
    END IF;

    v_bot := COALESCE(v_bridge.bot_id, public.matrix_bridge_provision_bot(v_bridge.id, v_link.created_by));
    UPDATE public.bridge_channels bc
       SET room_bound = false, room_proof = NULL, state = 'error', state_error = 'room_in_use'
     WHERE bc.room_id = p_room_id AND bc.room_bound AND bc.bot_id <> v_bot;
    DELETE FROM public.bridge_channels bc
     WHERE bc.bot_id = v_bot AND bc.room_id = p_room_id AND bc.channel_id <> v_link.channel_id;
    INSERT INTO public.bridge_channels
        (bot_id, channel_id, platform, room_id, room_bound, room_proof, direction, sender_mode, sender_mode_set_by_manager)
    VALUES (v_bot, v_link.channel_id, 'matrix', p_room_id, true, 'code', v_link.direction, v_link.sender_mode, true)
    ON CONFLICT (bot_id, channel_id) DO UPDATE
       SET room_id = EXCLUDED.room_id,
           room_bound = true,
           room_proof = 'code',
           room_alias = NULL,
           direction = EXCLUDED.direction,
           sender_mode = EXCLUDED.sender_mode,
           sender_mode_set_by_manager = true,
           state = NULL,
           state_error = NULL;
    PERFORM public.matrix_bridge_install_bot(v_bot, v_bridge.server_id, v_link.created_by);

    RETURN (SELECT jsonb_build_object('bridge_id', v_bridge.id, 'server_name', s.name,
                                      'channel_id', c.id, 'channel_name', c.name)
              FROM public.channels c
              JOIN public.servers s ON s.id = c.server_id
             WHERE c.id = v_link.channel_id);
END;
$$;

REVOKE ALL ON FUNCTION public.matrix_bridge_pair(uuid, uuid, text, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.matrix_bridge_pair(uuid, uuid, text, text, text) TO authenticated;
REVOKE ALL ON FUNCTION public.matrix_bridge_bind_room(uuid, uuid, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.matrix_bridge_bind_room(uuid, uuid, text, text, text) TO service_role;
REVOKE ALL ON FUNCTION public.matrix_bridge_link_room(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.matrix_bridge_link_room(text, text, text) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
