-- The bot of a managed bridge (discord_bridges.bot_id, matrix_bridges.bot_id) is owned by the
-- member who set the bridge up, and stays theirs after they stop managing the server. Its token
-- and its removal belong to the bridge: the hosted and instance bridges keep its token in Vault, a
-- self-run bridge gets one from a setup code, and deleting the bridge retires the bot
-- (discord_bridges_retire_bot, matrix_bridges_retire_bot). Deleting the bot row instead cascades
-- to every message it relayed (messages_bot_id_fkey).
--
--   bot_is_managed_bridge(bot)       the bot of a discord_bridges or matrix_bridges row
--   guard_bridge_bot_client_write    bots, BEFORE UPDATE OR DELETE: a client statement (role
--                                    authenticated or anon, trigger depth 1) deletes no managed
--                                    bridge bot and changes neither its bot_type nor is_active, as
--                                    guard_integration_bot_client_write (20261010800001)
--   guard_bridge_bot_token_client_write
--                                    bot_tokens, BEFORE INSERT OR UPDATE OR DELETE: no client
--                                    statement writes a token of a managed bridge bot. The baseline
--                                    policy "Bot owners can manage tokens" lets an owner insert a
--                                    token hash of their choosing.
--   rotate_bot_token                 as 20260930000001; refuses a managed bridge bot (42501)
--   get_owned_bridge_bots()          the caller's bots that managed bridges relay as:
--                                    {bot_id, platform 'discord' | 'matrix', server_id, server_name}
--   matrix_bridge_setup_code         as 20261126100001_matrix_bridges.sql; the comment on the owner
--                                    transfer states its effect alone
--
-- Converges by state: rerunning changes nothing.

BEGIN;

SET LOCAL lock_timeout = '3s';

CREATE OR REPLACE FUNCTION public.bot_is_managed_bridge(p_bot_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT EXISTS (SELECT 1 FROM public.discord_bridges b WHERE b.bot_id = p_bot_id)
        OR EXISTS (SELECT 1 FROM public.matrix_bridges b WHERE b.bot_id = p_bot_id);
$$;

-- The guards below run as the client role, which reads neither bridge table.
REVOKE ALL ON FUNCTION public.bot_is_managed_bridge(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bot_is_managed_bridge(uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.guard_bridge_bot_client_write()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF current_user NOT IN ('authenticated', 'anon') OR pg_trigger_depth() > 1
       OR NOT public.bot_is_managed_bridge(OLD.id) THEN
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    END IF;
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'A bridge bot is removed with its bridge, in Server settings > Bridges' USING ERRCODE = '42501';
    END IF;
    IF (NEW.bot_type, NEW.is_active) IS DISTINCT FROM (OLD.bot_type, OLD.is_active) THEN
        RAISE EXCEPTION 'A bridge bot''s type and state follow its bridge' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_bridge_bot_client_write() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS a_bots_bridge_bot_guard ON public.bots;
CREATE TRIGGER a_bots_bridge_bot_guard
    BEFORE UPDATE OR DELETE ON public.bots
    FOR EACH ROW EXECUTE FUNCTION public.guard_bridge_bot_client_write();

CREATE OR REPLACE FUNCTION public.guard_bridge_bot_token_client_write()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF current_user NOT IN ('authenticated', 'anon') OR pg_trigger_depth() > 1 THEN
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    END IF;
    IF (TG_OP <> 'INSERT' AND public.bot_is_managed_bridge(OLD.bot_id))
       OR (TG_OP <> 'DELETE' AND public.bot_is_managed_bridge(NEW.bot_id)) THEN
        RAISE EXCEPTION 'A bridge bot''s token comes from its bridge, in Server settings > Bridges' USING ERRCODE = '42501';
    END IF;
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_bridge_bot_token_client_write() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS a_bot_tokens_bridge_bot_guard ON public.bot_tokens;
CREATE TRIGGER a_bot_tokens_bridge_bot_guard
    BEFORE INSERT OR UPDATE OR DELETE ON public.bot_tokens
    FOR EACH ROW EXECUTE FUNCTION public.guard_bridge_bot_token_client_write();

CREATE OR REPLACE FUNCTION public.rotate_bot_token(p_bot_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_owner uuid;
BEGIN
    SELECT owner_id INTO v_owner FROM public.bots WHERE id = p_bot_id FOR UPDATE;

    IF v_owner IS NULL OR v_owner IS DISTINCT FROM public.get_current_profile_id() THEN
        RAISE EXCEPTION 'Bot not found or not owned by caller' USING ERRCODE = '42501';
    END IF;
    IF public.bot_is_managed_bridge(p_bot_id) THEN
        RAISE EXCEPTION 'A bridge bot''s token comes from its bridge, in Server settings > Bridges' USING ERRCODE = '42501';
    END IF;

    UPDATE public.bot_tokens
       SET is_active = false,
           revoked_at = now()
     WHERE bot_id = p_bot_id
       AND is_active;

    RETURN public.issue_bot_token(p_bot_id, 'Reset Token');
END;
$$;

REVOKE ALL ON FUNCTION public.rotate_bot_token(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rotate_bot_token(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.get_owned_bridge_bots()
RETURNS TABLE (bot_id uuid, platform text, server_id uuid, server_name text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT b.id, x.platform, s.id, s.name
      FROM public.bots b
      JOIN (SELECT d.bot_id, 'discord'::text AS platform, d.server_id FROM public.discord_bridges d
            UNION ALL
            SELECT m.bot_id, 'matrix'::text, m.server_id FROM public.matrix_bridges m) x
        ON x.bot_id = b.id
      JOIN public.servers s ON s.id = x.server_id
     WHERE b.owner_id = (SELECT public.get_current_profile_id())
     ORDER BY b.id;
$$;

REVOKE ALL ON FUNCTION public.get_owned_bridge_bots() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_owned_bridge_bots() TO authenticated;

CREATE OR REPLACE FUNCTION public.matrix_bridge_setup_code(p_bridge_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_bridge public.matrix_bridges := public.matrix_bridge_for_manager(p_bridge_id);
    v_caller uuid := public.get_current_profile_id();
    v_expires timestamptz := now() + interval '30 minutes';
    v_code text := public.matrix_bridge_new_code('MX');
BEGIN
    IF v_bridge.mode <> 'self' THEN
        RAISE EXCEPTION 'Setup codes are for self-run bridges' USING ERRCODE = '22023';
    END IF;
    IF v_bridge.bot_id IS NULL THEN
        PERFORM public.matrix_bridge_provision_bot(v_bridge.id, v_caller);
    ELSE
        -- The bot passes to a member who manages the server now.
        UPDATE public.bots b
           SET owner_id = v_caller
         WHERE b.id = v_bridge.bot_id
           AND NOT public.matrix_bridge_managed_by(b.owner_id, v_bridge.server_id);
    END IF;

    DELETE FROM public.matrix_bridge_setup_codes WHERE bridge_id = v_bridge.id;
    INSERT INTO public.matrix_bridge_setup_codes (code_hash, bridge_id, created_by, expires_at)
    VALUES (public.matrix_bridge_code_hash(v_code), v_bridge.id, v_caller, v_expires);

    RETURN jsonb_build_object('code', v_code, 'expires_at', v_expires);
END;
$$;

REVOKE ALL ON FUNCTION public.matrix_bridge_setup_code(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.matrix_bridge_setup_code(uuid) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
