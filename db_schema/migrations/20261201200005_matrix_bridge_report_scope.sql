-- Matrix bridge reports: what an instance bridge shows its managers, and rooms a bridge left.
--
-- The instance's Matrix bridge serves many servers on one connection. matrix_bridge_json showed the
-- managers of a server whatever snapshot the host last sent for its bridge: a room of another server
-- the connection is in reached them when the host's view of a bridge's pairs lagged its
-- configuration. A self-run or hosted bridge's bound room stayed bound
-- after the bridge was removed from it, and bridge_channels_bound_room_key kept it from every other
-- bridge of the instance until a manager unpaired it.
--
--   matrix_bridge_bound_rooms(bot, rooms)  the snapshot rooms whose room_id a bound pair of the bot
--                                          names, in their order
--   matrix_bridge_report_status            as 20261126100001_matrix_bridges.sql; a self-run or hosted
--                                          bridge's pair reported not_invited or room_not_found is
--                                          unbound
--   matrix_bridge_json                     as 20261126100003_matrix_bridge_hosting.sql; an instance
--                                          bridge's snapshot rooms are those its pairs bind when read.
--                                          The stored snapshot stays as reported: a room the host
--                                          lists before its code links it shows once linked.
--
-- Converges by state: rerunning changes nothing.

BEGIN;

SET LOCAL lock_timeout = '3s';

CREATE OR REPLACE FUNCTION public.matrix_bridge_bound_rooms(p_bot_id uuid, p_rooms jsonb)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT COALESCE(jsonb_agg(r.room ORDER BY r.ord), '[]'::jsonb)
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_rooms) = 'array' THEN p_rooms ELSE '[]'::jsonb END)
           WITH ORDINALITY AS r(room, ord)
     WHERE EXISTS (SELECT 1 FROM public.bridge_channels bc
                    WHERE bc.bot_id = p_bot_id AND bc.room_bound AND bc.room_id = r.room ->> 'room_id');
$$;

REVOKE ALL ON FUNCTION public.matrix_bridge_bound_rooms(uuid, jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- Report of the bridge whose bot is p_bot_id; NULL when the bot drives none, else {ok}.
--   every report   status, connection (kept when not given), bridge_version, last_seen_at, and the
--                  state and error of each pair named in p_pairs [{channel_id, state, error}]; 'ready'
--                  leaves an unbound pair as it is
--   status.ready   also the snapshot: a bridge without its homeserver sees no rooms
--   not_invited, room_not_found
--                  a pair's error when the bridge is out of its room and cannot get in. A self-run or
--                  hosted bridge's bound pair reported so is unbound: the room is free for another
--                  bridge, and this one binds it again once it is back in. An instance bridge's room
--                  is linked by a code alone and stays bound.
CREATE OR REPLACE FUNCTION public.matrix_bridge_report_status(
    p_bot_id uuid,
    p_connection text,
    p_status jsonb,
    p_snapshot jsonb,
    p_version text,
    p_pairs jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_bridge public.matrix_bridges;
BEGIN
    IF p_status IS NULL OR jsonb_typeof(p_status) <> 'object'
       OR p_snapshot IS NULL OR jsonb_typeof(p_snapshot) <> 'object'
       OR jsonb_typeof(p_snapshot -> 'rooms') IS DISTINCT FROM 'array'
       OR jsonb_typeof(COALESCE(p_pairs, '[]'::jsonb)) <> 'array' THEN
        RAISE EXCEPTION 'status must be an object, snapshot an object with a rooms array and pairs an array'
            USING ERRCODE = '22023';
    END IF;
    IF p_connection IS NOT NULL AND p_connection NOT IN ('application_service', 'account') THEN
        RAISE EXCEPTION 'connection must be application_service or account' USING ERRCODE = '22023';
    END IF;
    IF octet_length(p_status::text) > 65536 OR octet_length(p_snapshot::text) > 2097152
       OR octet_length(p_pairs::text) > 2097152 THEN
        RAISE EXCEPTION 'status report too large' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_bridge FROM public.matrix_bridges WHERE bot_id = p_bot_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    UPDATE public.matrix_bridges b
       SET status = p_status,
           connection = COALESCE(p_connection, b.connection),
           -- A kept snapshot keeps its TOAST value; an equal one would be written again.
           snapshot = CASE WHEN p_status -> 'ready' = 'true'::jsonb AND b.snapshot IS DISTINCT FROM p_snapshot
                           THEN p_snapshot ELSE b.snapshot END,
           bridge_version = left(NULLIF(btrim(p_version), ''), 64),
           last_seen_at = now()
     WHERE b.id = v_bridge.id;

    UPDATE public.bridge_channels bc
       SET state = r.state, state_error = r.error
      FROM (SELECT DISTINCT ON (lower(x ->> 'channel_id'))
                   (x ->> 'channel_id')::uuid AS channel_id,
                   CASE WHEN x ->> 'state' IN ('joining', 'ready', 'error') THEN x ->> 'state' END AS state,
                   left(NULLIF(btrim(x ->> 'error'), ''), 300) AS error
              FROM jsonb_array_elements(COALESCE(p_pairs, '[]'::jsonb)) x
             WHERE jsonb_typeof(x) = 'object'
               AND (x ->> 'channel_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
             ORDER BY lower(x ->> 'channel_id')) r
     WHERE bc.bot_id = p_bot_id AND bc.channel_id = r.channel_id
       AND (bc.room_bound OR r.state IS DISTINCT FROM 'ready')
       AND (bc.state, bc.state_error) IS DISTINCT FROM (r.state, r.error);

    IF v_bridge.mode <> 'instance' THEN
        UPDATE public.bridge_channels bc
           SET room_bound = false, room_proof = NULL
          FROM jsonb_array_elements(COALESCE(p_pairs, '[]'::jsonb)) x
         WHERE jsonb_typeof(x) = 'object'
           AND x ->> 'error' IN ('not_invited', 'room_not_found')
           AND (x ->> 'channel_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           AND bc.bot_id = p_bot_id AND bc.channel_id = (x ->> 'channel_id')::uuid
           AND bc.room_bound AND bc.room_id IS NOT NULL;
    END IF;

    RETURN jsonb_build_object('ok', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.matrix_bridge_json(p_bridge_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT jsonb_build_object(
               'id', b.id,
               'server_id', b.server_id,
               'bot_id', b.bot_id,
               'mode', b.mode,
               'connection', b.connection,
               'homeserver_url', b.homeserver_url,
               'has_account', EXISTS (SELECT 1 FROM public.matrix_bridge_secrets s
                                       WHERE s.bridge_id = b.id AND s.access_token_secret IS NOT NULL),
               'status', b.status,
               'snapshot', CASE WHEN b.mode = 'instance'
                                THEN jsonb_build_object('rooms', public.matrix_bridge_bound_rooms(b.bot_id, b.snapshot -> 'rooms'))
                                ELSE b.snapshot END,
               'bridge_version', b.bridge_version,
               'last_seen_at', b.last_seen_at,
               'created_at', b.created_at,
               'updated_at', b.updated_at,
               'pairs', COALESCE((
                   SELECT jsonb_agg(jsonb_build_object(
                              'channel_id', bc.channel_id,
                              'room_id', bc.room_id,
                              'room_alias', bc.room_alias,
                              'direction', bc.direction,
                              'sender_mode', bc.sender_mode,
                              'state', bc.state,
                              'state_error', bc.state_error) ORDER BY c.name, bc.channel_id)
                     FROM public.bridge_channels bc
                     JOIN public.channels c ON c.id = bc.channel_id
                    WHERE bc.bot_id = b.bot_id), '[]'::jsonb))
      FROM public.matrix_bridges b
     WHERE b.id = p_bridge_id;
$$;

REVOKE ALL ON FUNCTION public.matrix_bridge_json(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.matrix_bridge_report_status(uuid, text, jsonb, jsonb, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.matrix_bridge_report_status(uuid, text, jsonb, jsonb, text, jsonb) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
