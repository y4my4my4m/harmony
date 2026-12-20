-- Bot slash commands for members on other instances.
--
-- On the host of a server:
--   get_channel_bot_commands_as(profile, channel, thread)
--       The commands `profile` may run in the channel, as get_channel_bot_commands answers its
--       caller. Service role: the federation backend asks for a member of another instance, signed
--       by that member's actor.
--   invoke_bot_command_as(profile, channel, thread, command, path, options)
--       As invoke_bot_command, for `profile`. Service role, as above.
--   get_channel_bot_commands, invoke_bot_command
--       The two above for get_current_profile_id().
--   bot_interactions.revision
--       Bumped by every update of a row (z_bot_interactions_revision).
--   z_bot_interactions_remote
--       A change of status, error, replies or response of a row whose invoker is an account of
--       another instance queues federation job bot-interaction-remote {id}: the backend sends the
--       row to that instance.
--   bot_interaction_event
--       The invoker carries domain and is_local.
--
-- On the instance of the member:
--   remote_bot_interactions
--       An interaction on another instance, under its id there, for the local account that
--       invoked it. Written by the federation backend only; the invoker reads its own rows.
--   z_remote_bot_interactions_push
--       bot_interaction:update on user:<id>, as z_bot_interactions_push, with the bot.
--   get_my_bot_interactions
--       The caller's rows of both tables; a remote row carries `bot`.
--   purge_bot_interactions
--       Both tables, 24 h past expires_at.

BEGIN;

SET LOCAL lock_timeout = '3s';

ALTER TABLE public.bot_interactions ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS public.remote_bot_interactions (
    id uuid NOT NULL PRIMARY KEY,
    host text NOT NULL,
    server_id uuid NOT NULL REFERENCES public.servers(id) ON DELETE CASCADE,
    channel_id uuid NOT NULL REFERENCES public.channels(id) ON DELETE CASCADE,
    thread_id uuid REFERENCES public.threads(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    bot jsonb NOT NULL,
    command_name text NOT NULL,
    status text NOT NULL DEFAULT 'pending',
    error text,
    ephemeral boolean NOT NULL DEFAULT false,
    response_message_id uuid,
    replies jsonb NOT NULL DEFAULT '[]'::jsonb,
    revision bigint NOT NULL DEFAULT -1,
    created_at timestamptz NOT NULL DEFAULT now(),
    respond_by timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    CONSTRAINT remote_bot_interactions_status_check
        CHECK (status IN ('pending', 'delivered', 'deferred', 'responding', 'responded', 'failed', 'expired')),
    CONSTRAINT remote_bot_interactions_error_check
        CHECK (error IS NULL OR error IN ('offline', 'bot_cannot_post', 'automod_blocked', 'thread_locked', 'failed')),
    CONSTRAINT remote_bot_interactions_replies_check
        CHECK (jsonb_typeof(replies) = 'array' AND jsonb_array_length(replies) <= 11),
    CONSTRAINT remote_bot_interactions_bot_check
        CHECK (jsonb_typeof(bot) = 'object'
               AND jsonb_typeof(bot -> 'id') IS NOT DISTINCT FROM 'string'
               AND jsonb_typeof(bot -> 'username') IS NOT DISTINCT FROM 'string'),
    CONSTRAINT remote_bot_interactions_command_name_length CHECK (char_length(command_name) <= 100),
    CONSTRAINT remote_bot_interactions_host_length CHECK (char_length(host) <= 255)
);

CREATE INDEX IF NOT EXISTS idx_remote_bot_interactions_user_created ON public.remote_bot_interactions (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_remote_bot_interactions_expires ON public.remote_bot_interactions (expires_at);
CREATE INDEX IF NOT EXISTS idx_remote_bot_interactions_server ON public.remote_bot_interactions (server_id);
CREATE INDEX IF NOT EXISTS idx_remote_bot_interactions_channel ON public.remote_bot_interactions (channel_id);
CREATE INDEX IF NOT EXISTS idx_remote_bot_interactions_thread ON public.remote_bot_interactions (thread_id)
    WHERE thread_id IS NOT NULL;

COMMENT ON TABLE public.remote_bot_interactions IS
    'Slash command invocations of local accounts on servers hosted elsewhere, under the host''s interaction id. Written by the federation backend; the invoker reads own rows.';

ALTER TABLE public.remote_bot_interactions ENABLE ROW LEVEL SECURITY;
-- Guarded: a second run takes no lock for them (scripts/check-upgrade.sh).
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'remote_bot_interactions'
                      AND policyname = 'remote_bot_interactions_select_own') THEN
        CREATE POLICY remote_bot_interactions_select_own ON public.remote_bot_interactions
            AS PERMISSIVE FOR SELECT TO authenticated
            USING (user_id = (SELECT public.get_current_profile_id()));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'remote_bot_interactions'
                      AND policyname = 'remote_bot_interactions_service_role') THEN
        CREATE POLICY remote_bot_interactions_service_role ON public.remote_bot_interactions
            AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END;
$$;

REVOKE ALL ON public.remote_bot_interactions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.remote_bot_interactions TO authenticated;
GRANT ALL ON public.remote_bot_interactions TO service_role;

CREATE OR REPLACE FUNCTION public.get_channel_bot_commands_as(p_profile_id uuid, p_channel_id uuid, p_thread_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_state record;
    v_result jsonb;
BEGIN
    SELECT * INTO v_state
      FROM public.bot_command_caller_state(p_profile_id, p_channel_id, p_thread_id);
    IF v_state.o_error IS NOT NULL THEN
        RETURN '[]'::jsonb;
    END IF;

    WITH posting AS MATERIALIZED (
        SELECT b.id, b.username, b.display_name, b.avatar_url
          FROM public.bot_server_permissions i
          JOIN public.bots b ON b.id = i.bot_id
         WHERE i.server_id = v_state.o_server_id
           AND i.is_active IS TRUE
           AND b.is_active IS TRUE
           AND public.bot_channel_access(b.id, p_channel_id) = 'post'
    )
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
               'id', bc.id,
               'name', bc.name,
               'description', bc.description,
               'options', COALESCE(bc.options, '[]'::jsonb),
               'bot', jsonb_build_object('id', p.id, 'username', p.username,
                                         'display_name', p.display_name, 'avatar_url', p.avatar_url))
             ORDER BY lower(COALESCE(NULLIF(btrim(p.display_name), ''), p.username)), p.id, bc.name), '[]'::jsonb)
      INTO v_result
      FROM posting p
      JOIN public.bot_commands bc ON bc.bot_id = p.id
     WHERE bc.command_type = 'slash'
       AND (COALESCE(bc.required_permissions, 0) & ~v_state.o_mask) = 0;
    RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_channel_bot_commands(p_channel_id uuid, p_thread_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT public.get_channel_bot_commands_as(public.get_current_profile_id(), p_channel_id, p_thread_id)
$$;

CREATE OR REPLACE FUNCTION public.invoke_bot_command_as(
    p_profile_id uuid, p_channel_id uuid, p_thread_id uuid, p_command_id uuid, p_path text[], p_options jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller uuid := p_profile_id;
    v_path text[] := COALESCE(p_path, '{}'::text[]);
    v_state record;
    v_command public.bot_commands%ROWTYPE;
    v_options jsonb;
    v_last timestamptz;
    v_count integer;
    v_oldest timestamptz;
    v_row public.bot_interactions%ROWTYPE;
BEGIN
    PERFORM public.purge_bot_interactions(100);

    SELECT * INTO v_state FROM public.bot_command_caller_state(v_caller, p_channel_id, p_thread_id);
    IF v_state.o_error IS NOT NULL THEN
        RAISE EXCEPTION '%', v_state.o_error USING ERRCODE = 'P0001';
    END IF;

    SELECT bc.* INTO v_command
      FROM public.bot_commands bc
     WHERE bc.id = p_command_id AND bc.command_type = 'slash';
    IF NOT FOUND OR public.bot_channel_access(v_command.bot_id, p_channel_id) <> 'post' THEN
        RAISE EXCEPTION 'BOT_COMMAND_UNAVAILABLE' USING ERRCODE = 'P0001';
    END IF;
    IF (COALESCE(v_command.required_permissions, 0) & ~v_state.o_mask) <> 0 THEN
        RAISE EXCEPTION 'BOT_COMMAND_FORBIDDEN' USING ERRCODE = 'P0001';
    END IF;

    -- As automod_check_message: a server_member_timeouts row in force refuses the member.
    IF EXISTS (SELECT 1 FROM public.server_member_timeouts t
                WHERE t.server_id = v_state.o_server_id AND t.user_id = v_caller AND t.until > now()) THEN
        RAISE EXCEPTION 'BOT_COMMAND_TIMED_OUT' USING ERRCODE = 'P0001';
    END IF;

    -- As enforce_channel_slowmode, counting the caller's invocations in the channel with its
    -- messages. MANAGE_MESSAGES (bit 21) is exempt.
    IF v_state.o_slowmode > 0 AND (v_state.o_mask & 2097152) = 0 THEN
        SELECT max(x.at) INTO v_last
          FROM (SELECT max(m.created_at) AS at
                  FROM public.messages m
                 WHERE m.channel_id = p_channel_id AND m.user_id = v_caller
                   AND m.created_at > now() - make_interval(secs => v_state.o_slowmode)
                UNION ALL
                SELECT max(bi.created_at)
                  FROM public.bot_interactions bi
                 WHERE bi.channel_id = p_channel_id AND bi.user_id = v_caller
                   AND bi.created_at > now() - make_interval(secs => v_state.o_slowmode)) x;
        IF v_last IS NOT NULL THEN
            RAISE EXCEPTION 'BOT_COMMAND_SLOWMODE:%',
                GREATEST(1, ceil(v_state.o_slowmode - extract(epoch FROM (now() - v_last))))::integer
                USING ERRCODE = 'P0001';
        END IF;
    END IF;

    v_options := public.bot_command_options(v_command.options, v_path, p_options, v_state.o_server_id,
                                            v_caller, v_command.name);

    IF NOT EXISTS (SELECT 1 FROM public.bot_presence bp
                    WHERE bp.bot_id = v_command.bot_id
                      AND COALESCE(bp.status, 'offline') IN ('online', 'idle', 'dnd')
                      AND bp.last_heartbeat_at >= now() - interval '90 seconds') THEN
        RAISE EXCEPTION 'BOT_COMMAND_BOT_OFFLINE' USING ERRCODE = 'P0001';
    END IF;

    -- 5 per 10 s per account. The lock orders concurrent invocations of one account.
    PERFORM pg_advisory_xact_lock(hashtextextended('bot_interactions:' || v_caller::text, 0));
    SELECT count(*), min(x.created_at) INTO v_count, v_oldest
      FROM (SELECT bi.created_at
              FROM public.bot_interactions bi
             WHERE bi.user_id = v_caller AND bi.created_at > now() - interval '10 seconds'
             ORDER BY bi.created_at DESC
             LIMIT 5) x;
    IF v_count >= 5 THEN
        RAISE EXCEPTION 'BOT_COMMAND_RATE_LIMITED:%',
            GREATEST(1, ceil(extract(epoch FROM (v_oldest + interval '10 seconds' - now()))))::integer
            USING ERRCODE = 'P0001';
    END IF;

    INSERT INTO public.bot_interactions (bot_id, command_id, server_id, channel_id, thread_id, user_id,
                                         command_name, data)
    VALUES (v_command.bot_id, v_command.id, v_state.o_server_id, p_channel_id, p_thread_id, v_caller,
            array_to_string(ARRAY[v_command.name] || v_path, ' '),
            jsonb_build_object('id', v_command.id, 'name', v_command.name, 'type', 1, 'options', v_options))
    RETURNING * INTO v_row;

    UPDATE public.bot_commands bc
       SET usage_count = COALESCE(bc.usage_count, 0) + 1, last_used_at = now()
     WHERE bc.id = v_command.id;

    RETURN jsonb_build_object('id', v_row.id,
                              'respond_in_ms', public.bot_interaction_ms(v_row.respond_by),
                              'expires_in_ms', public.bot_interaction_ms(v_row.expires_at));
END;
$$;

CREATE OR REPLACE FUNCTION public.invoke_bot_command(
    p_channel_id uuid, p_thread_id uuid, p_command_id uuid, p_path text[], p_options jsonb)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT public.invoke_bot_command_as(public.get_current_profile_id(), p_channel_id, p_thread_id, p_command_id, p_path, p_options)
$$;

CREATE OR REPLACE FUNCTION public.bot_interaction_event(p_row public.bot_interactions)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_perms jsonb := public.get_user_permissions(p_row.user_id, p_row.server_id, p_row.channel_id);
BEGIN
    RETURN jsonb_build_object(
        'id', p_row.id,
        'bot_id', p_row.bot_id,
        'type', 2,
        'server_id', p_row.server_id,
        'channel_id', p_row.channel_id,
        'thread_id', p_row.thread_id,
        'user', (SELECT jsonb_build_object('id', p.id, 'username', p.username, 'display_name', p.display_name,
                                           'avatar_url', p.avatar_url, 'bot', false,
                                           'domain', p.domain, 'is_local', p.is_local IS TRUE)
                   FROM public.profiles p WHERE p.id = p_row.user_id),
        'member', jsonb_build_object(
            'nickname', (SELECT us.nickname FROM public.user_servers us
                          WHERE us.user_id = p_row.user_id AND us.server_id = p_row.server_id),
            'roles', COALESCE((SELECT jsonb_agg(ur.role_id ORDER BY sr.position DESC, ur.role_id)
                                 FROM public.user_roles ur
                                 JOIN public.server_roles sr ON sr.id = ur.role_id
                                WHERE ur.user_id = p_row.user_id AND ur.server_id = p_row.server_id
                                  AND sr.is_default IS NOT TRUE), '[]'::jsonb),
            'permissions', COALESCE((SELECT jsonb_agg(t.n ORDER BY t.i)
                                       FROM unnest(public.permission_bit_names()) WITH ORDINALITY AS t(n, i)
                                      WHERE v_perms -> t.n = 'true'::jsonb), '[]'::jsonb)),
        'data', COALESCE(p_row.data, '{}'::jsonb)
                || jsonb_build_object('resolved', public.bot_interaction_resolved(p_row.bot_id, p_row.server_id, p_row.data)),
        'created_at', p_row.created_at,
        'respond_by', p_row.respond_by,
        'expires_at', p_row.expires_at);
END;
$$;

CREATE OR REPLACE FUNCTION public.purge_bot_interactions(p_limit integer DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_removed integer;
    v_remote integer;
BEGIN
    DELETE FROM public.bot_interactions bi
     WHERE bi.id IN (SELECT x.id FROM public.bot_interactions x
                      WHERE x.expires_at < now() - interval '24 hours'
                      ORDER BY x.expires_at
                      LIMIT p_limit
                      FOR UPDATE SKIP LOCKED);
    GET DIAGNOSTICS v_removed = ROW_COUNT;
    DELETE FROM public.remote_bot_interactions r
     WHERE r.id IN (SELECT x.id FROM public.remote_bot_interactions x
                     WHERE x.expires_at < now() - interval '24 hours'
                     ORDER BY x.expires_at
                     LIMIT p_limit
                     FOR UPDATE SKIP LOCKED);
    GET DIAGNOSTICS v_remote = ROW_COUNT;
    RETURN v_removed + v_remote;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_my_bot_interactions(p_ids uuid[])
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT COALESCE(jsonb_agg(x.row ORDER BY x.created_at, x.id), '[]'::jsonb)
      FROM (SELECT bi.created_at, bi.id, jsonb_build_object(
                       'id', bi.id,
                       'bot_id', bi.bot_id,
                       'channel_id', bi.channel_id,
                       'thread_id', bi.thread_id,
                       'command_name', bi.command_name,
                       'status', bi.status,
                       'error', bi.error,
                       'ephemeral', bi.ephemeral,
                       'response_message_id', bi.response_message_id,
                       'replies', bi.replies,
                       'respond_in_ms', public.bot_interaction_ms(bi.respond_by),
                       'expires_in_ms', public.bot_interaction_ms(bi.expires_at)) AS row
              FROM public.bot_interactions bi
             WHERE bi.user_id = public.get_current_profile_id()
               AND bi.id = ANY ((p_ids)[1:50])
            UNION ALL
            SELECT r.created_at, r.id, jsonb_build_object(
                       'id', r.id,
                       'bot_id', r.bot ->> 'id',
                       'bot', r.bot,
                       'channel_id', r.channel_id,
                       'thread_id', r.thread_id,
                       'command_name', r.command_name,
                       'status', r.status,
                       'error', r.error,
                       'ephemeral', r.ephemeral,
                       'response_message_id', r.response_message_id,
                       'replies', r.replies,
                       'respond_in_ms', public.bot_interaction_ms(r.respond_by),
                       'expires_in_ms', public.bot_interaction_ms(r.expires_at))
              FROM public.remote_bot_interactions r
             WHERE r.user_id = public.get_current_profile_id()
               AND r.id = ANY ((p_ids)[1:50])) x
$$;

CREATE OR REPLACE FUNCTION public.bot_interaction_revision()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    NEW.revision := OLD.revision + 1;
    RETURN NEW;
END;
$$;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.bot_interactions'::regclass
                      AND tgname = 'z_bot_interactions_revision') THEN
        CREATE TRIGGER z_bot_interactions_revision
            BEFORE UPDATE ON public.bot_interactions
            FOR EACH ROW
            EXECUTE FUNCTION public.bot_interaction_revision();
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.bot_interaction_remote()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = NEW.user_id AND p.is_local IS NOT TRUE) THEN
        PERFORM public.queue_federation_job('bot-interaction-remote',
                                            jsonb_build_object('id', NEW.id, 'revision', NEW.revision), 3);
    END IF;
    RETURN NULL;
END;
$$;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.bot_interactions'::regclass
                      AND tgname = 'z_bot_interactions_remote') THEN
        CREATE TRIGGER z_bot_interactions_remote
            AFTER UPDATE ON public.bot_interactions
            FOR EACH ROW
            WHEN (OLD.status IS DISTINCT FROM NEW.status
                  OR OLD.replies IS DISTINCT FROM NEW.replies
                  OR OLD.error IS DISTINCT FROM NEW.error
                  OR OLD.response_message_id IS DISTINCT FROM NEW.response_message_id)
            EXECUTE FUNCTION public.bot_interaction_remote();
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.remote_bot_interaction_push()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    -- A failed broadcast never blocks the update.
    BEGIN
        PERFORM realtime.send(
            jsonb_build_object(
                'type', 'bot_interaction:update',
                'id', NEW.id,
                'bot_id', NEW.bot ->> 'id',
                'bot', NEW.bot,
                'channel_id', NEW.channel_id,
                'thread_id', NEW.thread_id,
                'command_name', NEW.command_name,
                'status', NEW.status,
                'error', NEW.error,
                'ephemeral', NEW.ephemeral,
                'response_message_id', NEW.response_message_id,
                'reply', (SELECT r.e
                            FROM jsonb_array_elements(NEW.replies) WITH ORDINALITY AS r(e, i)
                           ORDER BY COALESCE((r.e ->> 'edited_at')::timestamptz, (r.e ->> 'created_at')::timestamptz) DESC NULLS LAST,
                                    r.i DESC
                           LIMIT 1),
                'reply_count', jsonb_array_length(NEW.replies),
                'expires_in_ms', public.bot_interaction_ms(NEW.expires_at)
            ),
            'user_event',
            'user:' || NEW.user_id::text,
            true
        );
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'remote_bot_interaction_push: %', SQLERRM;
    END;
    RETURN NULL;
END;
$$;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.remote_bot_interactions'::regclass
                      AND tgname = 'z_remote_bot_interactions_push') THEN
        CREATE TRIGGER z_remote_bot_interactions_push
            AFTER INSERT OR UPDATE ON public.remote_bot_interactions
            FOR EACH ROW
            EXECUTE FUNCTION public.remote_bot_interaction_push();
    END IF;
END;
$$;

DO $$
DECLARE
    fn regprocedure;
BEGIN
    FOR fn IN
        SELECT p.oid::regprocedure FROM pg_catalog.pg_proc p
         WHERE p.pronamespace = 'public'::regnamespace
           AND p.proname IN ('bot_interaction_revision', 'bot_interaction_remote', 'remote_bot_interaction_push',
                             'bot_interaction_event')
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', fn);
    END LOOP;

    FOR fn IN
        SELECT p.oid::regprocedure FROM pg_catalog.pg_proc p
         WHERE p.pronamespace = 'public'::regnamespace
           AND p.proname IN ('get_channel_bot_commands_as', 'invoke_bot_command_as', 'purge_bot_interactions')
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn);
    END LOOP;

    FOR fn IN
        SELECT p.oid::regprocedure FROM pg_catalog.pg_proc p
         WHERE p.pronamespace = 'public'::regnamespace
           AND p.proname IN ('get_channel_bot_commands', 'invoke_bot_command', 'get_my_bot_interactions')
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', fn);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', fn);
    END LOOP;
END;
$$;

-- As 20261110400001_bot_slash_commands.sql: the definers run as postgres.
DO $$
DECLARE
    fn regprocedure;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
        RAISE NOTICE 'postgres role absent, ownership left with %', current_user;
        RETURN;
    END IF;
    FOR fn IN
        SELECT p.oid::regprocedure FROM pg_catalog.pg_proc p
         WHERE p.pronamespace = 'public'::regnamespace
           AND p.proname IN ('get_channel_bot_commands_as', 'invoke_bot_command_as', 'get_channel_bot_commands',
                             'invoke_bot_command', 'bot_interaction_event', 'purge_bot_interactions',
                             'get_my_bot_interactions', 'bot_interaction_revision', 'bot_interaction_remote',
                             'remote_bot_interaction_push')
           AND pg_get_userbyid(p.proowner) <> 'postgres'
    LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO postgres', fn);
    END LOOP;
    IF pg_get_userbyid((SELECT c.relowner FROM pg_class c WHERE c.oid = 'public.remote_bot_interactions'::regclass)) <> 'postgres' THEN
        ALTER TABLE public.remote_bot_interactions OWNER TO postgres;
    END IF;
END;
$$;

COMMIT;

NOTIFY pgrst, 'reload schema';
