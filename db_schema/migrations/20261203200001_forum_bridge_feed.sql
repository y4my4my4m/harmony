-- Discord bridge forum pairs: change feeds the bot gateway polls, and the bridge's writes.
--
-- threads.state_changed_at: when the thread's name, archive state, lock, pin, tags or archive
--   duration last changed, or the cause of its close (threads.auto_archived) (THREAD_UPDATE). updated_at moves with every message of the thread
--   (update_threads_updated_at), so it cannot tell these apart. Only the trigger writes it: an
--   inserted row starts NULL and a supplied value is replaced. clock_timestamp(), not now(): a long
--   transaction's change is stamped near its commit. A history import's writes are not stamped,
--   nor a deleted tag leaving its posts (harmony.forum_tag_cascade): the forum's FORUM_UPDATE
--   stands for them.
-- forum_settings.updated_at moves with every change to the forum's settings or tags (FORUM_UPDATE),
--   whoever writes them: settings RPCs, federation, the bridge.
-- thread_state_changes, forum_setting_changes: those two feeds a page at a time, rows after
--   (stamp, id) in that order, with the database clock; as channel_message_changes (20261009000001).
-- bot_update_thread: a Discord bridge bot changes a thread its bridge paired (discord_bridge_threads):
--   name, archived, locked, auto_archive_duration, and in a forum pinned and applied_tags; a change
--   of archived, locked, pinned or applied_tags needs MANAGE_THREADS in the channel
--   (bot_channel_bits), as a member's. Pinning
--   unpins the forum's other post. A bridged thread keeps moderated tags, as bot_create_thread;
--   require_tag is not applied. A name is its Discord author's text: it is stored as 'Thread' where
--   bridge_privacy_hides hides the words of the thread's starter (the notice's discord_user, or the
--   patch's) or of the author of the message it is on, written now; a thread opened or erased as
--   'Thread' names no starter and keeps that title unless the patch names one.
-- bot_create_thread: p_auto_archive_duration (60, 1440, 4320 or 10080 minutes; 1440 without it). A
--   bridged thread idles out on Harmony when its Discord thread does.
-- bot_create_thread, bot_update_thread: AutoMod judges the title of a new thread, and a new name,
--   as a message of the bot in the thread's channel, of the bridged Discord author it names
--   (automod_bot_thread_title): exempt_bots applies as to the bot's messages. A blocked title
--   writes nothing, leaves AutoMod's event and alert (forum_post_blocked), and the call returns
--   NULL; bot_create_thread opens a bridged thread (p_discord_thread_id) under the title 'Thread'
--   instead, once the event and alert are left.
-- bot_post_starts: forum posts a bot opened whose first message has not arrived. bot_create_thread
--   adds the row with what reopens the post (args: its stored title, tags, Discord pair and named
--   starter; no starter and 'Thread' where the title was withheld).
--   bot_discard_post_start removes such a post of the bot, with its notice, while it holds no
--   message and is not locked, closed or pinned, and keeps the row (discarded_at).
--   bot_reopen_post_start opens a discarded post again under its id, or answers the post its
--   Discord thread is paired with now. bot_sweep_post_starts
--   discards the posts opened more than p_grace_seconds ago, drops the rows of posts that hold a
--   message or are gone, drops discarded rows after 30 days, and clears the title and starter of a
--   row whose starter bridge_privacy_hides hides.
-- bot_save_forum_tag, bot_delete_forum_tag: a Discord bridge bot whose bridge pairs the forum
--   (discord_bridge_channels), installed with manage_channels and holding MANAGE_CHANNELS there,
--   creates, changes or deletes one of its tags, then forum_changed.
-- bot_update_forum_settings: the same bridge sets the forum's require_tag, default sort and layout,
--   and default reaction (unicode), as /bridge clone-server copies them from Discord.
-- bridge_import_thread: as 20261123300004_bridge_thread_titles.sql, plus applied_tags (at most 5 tag
--   ids; a_threads_forum_rules keeps those of the forum) and pinned (the forum's other post loses the
--   pin; only for a bot holding MANAGE_THREADS there): a history import brings a Discord forum's
--   posts with their tags and pin. A post's starter
--   message is inside it, so a forum post is imported standalone. auto_archive_duration (as
--   bot_create_thread) and, for an open thread, last_active_at (its last message or reopen on
--   Discord, kept as last_message_at): auto_archive_threads() leaves open a thread Discord shows open.
-- A copy's thread or forum follows its host: all three refuse it.
--
-- Error messages added, each beginning with its code:
--   BRIDGE_THREAD_NOT_PAIRED   42501  no bridge of the bot paired the thread
--   BRIDGE_CHANNEL_NOT_PAIRED  42501  no bridge of the bot pairs the forum
--   MANAGE_THREADS_REQUIRED    42501  a lock, close, pin or tag change without MANAGE_THREADS
--   MANAGE_CHANNELS_REQUIRED   42501  a forum tag or settings write without manage_channels and MANAGE_CHANNELS
--   FORUM_REMOTE               42501  the thread or forum belongs to a copy
--   THREAD_NOT_FORUM_POST      22023  pinned or applied_tags on a thread outside a forum
--   FORUM_TAG_EMOJI            22023  emoji not 1 to 64 characters without whitespace
--   FORUM_SETTING_INVALID      22023  an unknown setting or a value it does not take
--   FORUM_TAG_NAME, FORUM_TAG_DUPLICATE, FORUM_TAGS_LIMIT as save_forum_tags;
--   FORUM_TAG_LIMIT, FORUM_TAG_UNKNOWN as forum_post_tags_checked.
--
-- Converges by state.

BEGIN;

SET LOCAL lock_timeout = '3s';

-- ---------------------------------------------------------------------------
-- Feeds
-- ---------------------------------------------------------------------------

ALTER TABLE public.threads ADD COLUMN IF NOT EXISTS state_changed_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_threads_state_changed
    ON public.threads(state_changed_at, id) WHERE state_changed_at IS NOT NULL;

CREATE OR REPLACE FUNCTION public.stamp_thread_state_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    -- Read inline: the trigger runs as the writer, who cannot execute is_history_import().
    IF TG_OP = 'INSERT' THEN
        NEW.state_changed_at := NULL;
    ELSIF current_setting('harmony.history_import', true) = 'true'
       OR current_setting('harmony.forum_tag_cascade', true) = 'on' THEN
        NEW.state_changed_at := OLD.state_changed_at;
    ELSIF NEW.name IS DISTINCT FROM OLD.name
       OR NEW.archived IS DISTINCT FROM OLD.archived
       OR NEW.locked IS DISTINCT FROM OLD.locked
       OR NEW.pinned IS DISTINCT FROM OLD.pinned
       OR NEW.applied_tags IS DISTINCT FROM OLD.applied_tags
       OR NEW.auto_archived IS DISTINCT FROM OLD.auto_archived
       OR NEW.auto_archive_duration IS DISTINCT FROM OLD.auto_archive_duration THEN
        NEW.state_changed_at := clock_timestamp();
    ELSE
        NEW.state_changed_at := OLD.state_changed_at;
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.stamp_thread_state_change() FROM PUBLIC, anon, authenticated;

-- Last of the BEFORE triggers: after a_threads_forum_rules settles applied_tags and pinned, and after
-- a_threads_client_write_guard, which refuses a client's own value.
CREATE OR REPLACE TRIGGER zz_threads_state_changed
    BEFORE INSERT OR UPDATE ON public.threads
    FOR EACH ROW EXECUTE FUNCTION public.stamp_thread_state_change();

CREATE OR REPLACE FUNCTION public.stamp_forum_settings_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    NEW.updated_at := clock_timestamp();
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.stamp_forum_settings_change() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER a_forum_settings_stamp
    BEFORE UPDATE ON public.forum_settings
    FOR EACH ROW EXECUTE FUNCTION public.stamp_forum_settings_change();

CREATE OR REPLACE FUNCTION public.forum_tags_touch_forum()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    UPDATE public.forum_settings
       SET updated_at = clock_timestamp()
     WHERE channel_id = CASE WHEN TG_OP = 'DELETE' THEN OLD.channel_id ELSE NEW.channel_id END;
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.forum_tags_touch_forum() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER z_forum_tags_touch_forum
    AFTER INSERT OR UPDATE OR DELETE ON public.forum_tags
    FOR EACH ROW EXECUTE FUNCTION public.forum_tags_touch_forum();

CREATE INDEX IF NOT EXISTS idx_forum_settings_updated
    ON public.forum_settings(updated_at, channel_id);

-- Each element of 'rows' is to_jsonb of a threads row. A NULL position returns no rows.
CREATE OR REPLACE FUNCTION public.thread_state_changes(
    p_after_at timestamptz,
    p_after_id uuid,
    p_limit integer DEFAULT 200)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT jsonb_build_object(
        'now', now(),
        'rows', COALESCE((
            SELECT jsonb_agg(to_jsonb(t) ORDER BY t.state_changed_at, t.id)
              FROM (SELECT *
                      FROM public.threads
                     WHERE state_changed_at IS NOT NULL
                       AND (state_changed_at, id) > (p_after_at, p_after_id)
                     ORDER BY state_changed_at, id
                     LIMIT LEAST(GREATEST(COALESCE(p_limit, 200), 1), 1000)) t
        ), '[]'::jsonb));
$$;

COMMENT ON FUNCTION public.thread_state_changes(timestamptz, uuid, integer) IS
    'Threads whose state_changed_at is after a (stamp, id) position, in that order, with the database clock (bot gateway, service role).';
REVOKE ALL ON FUNCTION public.thread_state_changes(timestamptz, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.thread_state_changes(timestamptz, uuid, integer) TO service_role;

-- Each element of 'rows' is {channel_id, updated_at}. A NULL position returns no rows.
CREATE OR REPLACE FUNCTION public.forum_setting_changes(
    p_after_at timestamptz,
    p_after_id uuid,
    p_limit integer DEFAULT 200)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT jsonb_build_object(
        'now', now(),
        'rows', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('channel_id', f.channel_id, 'updated_at', f.updated_at)
                             ORDER BY f.updated_at, f.channel_id)
              FROM (SELECT channel_id, updated_at
                      FROM public.forum_settings
                     WHERE (updated_at, channel_id) > (p_after_at, p_after_id)
                     ORDER BY updated_at, channel_id
                     LIMIT LEAST(GREATEST(COALESCE(p_limit, 200), 1), 1000)) f
        ), '[]'::jsonb));
$$;

COMMENT ON FUNCTION public.forum_setting_changes(timestamptz, uuid, integer) IS
    'Forums whose settings or tags changed after an (updated_at, channel_id) position, in that order, with the database clock (bot gateway, service role).';
REVOKE ALL ON FUNCTION public.forum_setting_changes(timestamptz, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.forum_setting_changes(timestamptz, uuid, integer) TO service_role;

-- ---------------------------------------------------------------------------
-- Bridge writes
-- ---------------------------------------------------------------------------

-- harmony.automod_thread_bot: transaction-local, {bot_id, discord_user} while bot_create_thread
-- or bot_update_thread writes a thread, else unset or ''. A thread's title, inserted or changed
-- under it, is judged as an INSERT or UPDATE of a text message of that bot in the thread's
-- channel by the bot gateway's role (automod_check_message). A blocked title raises SQLSTATE
-- HF002; its DETAIL is harmony.automod_noted, which the rollback of the caller's block undoes.
-- Sorts after sanitize_thread_name_trigger.
CREATE OR REPLACE FUNCTION public.automod_bot_thread_title()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_bot jsonb := NULLIF(current_setting('harmony.automod_thread_bot', true), '')::jsonb;
    v_judged public.messages;
BEGIN
    IF current_setting('harmony.history_import', true) = 'true'
       OR (TG_OP = 'UPDATE' AND NEW.name IS NOT DISTINCT FROM OLD.name) THEN
        RETURN NEW;
    END IF;
    v_judged.channel_id := NEW.channel_id;
    v_judged.bot_id := (v_bot ->> 'bot_id')::uuid;
    v_judged.metadata := jsonb_strip_nulls(jsonb_build_object('discord_user', v_bot -> 'discord_user'));
    v_judged.content := jsonb_build_array(jsonb_build_object('type', 'text', 'text', NEW.name));
    v_judged.encrypted := false;
    IF NOT public.automod_check_message(v_judged, TG_OP, 'service_role') THEN
        RAISE EXCEPTION 'AUTOMOD_BLOCKED'
            USING ERRCODE = 'HF002', DETAIL = COALESCE(current_setting('harmony.automod_noted', true), '[]');
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.automod_bot_thread_title() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER trg_moderate_bot_thread_title
    BEFORE INSERT OR UPDATE OF name ON public.threads
    FOR EACH ROW WHEN (current_setting('harmony.automod_thread_bot', true) <> '')
    EXECUTE FUNCTION public.automod_bot_thread_title();

-- The bits a bot holds in a channel: botChannelMask (bot-gateway/src/auth/botPermissions.ts), and
-- in a channel listed in the install's allowed_channel_ids also the install's own bits, which
-- @everyone's override does not take there (botCanWriteChannel, botManagesThreads). 0 where the
-- bot has no active install or cannot see the channel. The install's bits are bot_install_mask's,
-- with MANAGE_THREADS (bit 32) for manage_channels and SEND_MESSAGES_IN_THREADS and
-- CREATE_PUBLIC_THREADS (bits 13, 14) for send_messages, as installMask.
CREATE OR REPLACE FUNCTION public.bot_channel_bits(p_bot_id uuid, p_channel_id uuid)
RETURNS bigint
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    v_server_id uuid;
    v_install jsonb;
    v_ids jsonb;
    v_listed boolean;
    v_own bigint;
    v_everyone uuid;
    v_permissions bigint;
    v_allow bigint;
    v_deny bigint;
    v_base bigint;
    v_mask bigint;
BEGIN
    SELECT c.server_id INTO v_server_id FROM public.channels c WHERE c.id = p_channel_id;
    SELECT to_jsonb(i) INTO v_install
      FROM public.bot_server_permissions i
     WHERE i.bot_id = p_bot_id AND i.server_id = v_server_id AND i.is_active IS TRUE
     LIMIT 1;
    IF v_install IS NULL THEN
        RETURN 0;
    END IF;
    v_ids := v_install -> 'allowed_channel_ids';
    v_listed := jsonb_typeof(v_ids) = 'array' AND v_ids @> jsonb_build_array(p_channel_id::text);
    IF jsonb_typeof(v_ids) = 'array' AND NOT v_listed THEN
        RETURN 0;
    END IF;
    v_own := public.bot_install_mask(v_install)
           | CASE WHEN v_install -> 'manage_channels' = 'true'::jsonb THEN 4294967296 ELSE 0 END
           | CASE WHEN v_install -> 'send_messages' = 'true'::jsonb THEN 24576 ELSE 0 END;

    SELECT r.id, r.permissions INTO v_everyone, v_permissions
      FROM public.server_roles r
     WHERE r.server_id = v_server_id AND r.is_default = true
     LIMIT 1;
    IF v_everyone IS NOT NULL THEN
        SELECT bit_or(COALESCE(o.allow_permissions, 0)), bit_or(COALESCE(o.deny_permissions, 0))
          INTO v_allow, v_deny
          FROM public.channel_permission_overrides o
         WHERE o.channel_id = p_channel_id AND o.role_id = v_everyone AND o.user_id IS NULL;
    END IF;
    -- ADMINISTRATOR is bit 0, VIEW_CHANNEL bit 1.
    v_base := COALESCE(v_permissions, 0) | v_own;
    v_mask := CASE WHEN (v_base & 1) <> 0 THEN -1
                   ELSE (v_base & ~COALESCE(v_deny, 0)) | COALESCE(v_allow, 0) END;
    IF v_listed THEN
        RETURN v_mask | v_own;
    END IF;
    RETURN CASE WHEN (v_mask & 2) <> 0 THEN v_mask ELSE 0 END;
END;
$$;

REVOKE ALL ON FUNCTION public.bot_channel_bits(uuid, uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.bot_update_thread(p_bot_id uuid, p_thread_id uuid, p_patch jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_thread public.threads%ROWTYPE;
    v_type smallint;
    v_local boolean;
    v_server uuid;
    v_key text;
    v_name text;
    v_tags uuid[];
    v_notice jsonb;
    v_starter text;
    v_message_author text;
    v_noted text;
BEGIN
    IF p_patch IS NULL OR jsonb_typeof(p_patch) <> 'object' THEN
        RAISE EXCEPTION 'p_patch must be an object' USING ERRCODE = '22023';
    END IF;
    FOR v_key IN SELECT jsonb_object_keys(p_patch) LOOP
        IF v_key NOT IN ('name', 'archived', 'locked', 'pinned', 'applied_tags', 'auto_archive_duration', 'discord_user') THEN
            RAISE EXCEPTION 'Unknown thread field %', v_key USING ERRCODE = '22023';
        END IF;
        IF v_key = 'discord_user' AND jsonb_typeof(p_patch -> v_key) <> 'object' THEN
            RAISE EXCEPTION 'discord_user must be an object' USING ERRCODE = '22023';
        END IF;
        IF v_key IN ('archived', 'locked', 'pinned') AND jsonb_typeof(p_patch -> v_key) <> 'boolean' THEN
            RAISE EXCEPTION '% must be a boolean', v_key USING ERRCODE = '22023';
        END IF;
        IF v_key = 'auto_archive_duration' AND (jsonb_typeof(p_patch -> v_key) <> 'number'
           OR (p_patch ->> v_key) <> ALL (ARRAY['60', '1440', '4320', '10080'])) THEN
            RAISE EXCEPTION 'auto_archive_duration must be 60, 1440, 4320 or 10080' USING ERRCODE = '22023';
        END IF;
    END LOOP;

    SELECT * INTO v_thread FROM public.threads WHERE id = p_thread_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Thread not found' USING ERRCODE = 'P0002';
    END IF;
    IF NOT EXISTS (SELECT 1
                     FROM public.discord_bridge_threads bt
                     JOIN public.discord_bridges b ON b.id = bt.bridge_id
                    WHERE bt.thread_id = p_thread_id AND b.bot_id = p_bot_id) THEN
        RAISE EXCEPTION 'BRIDGE_THREAD_NOT_PAIRED' USING ERRCODE = '42501',
            HINT = 'Only the bridge that paired the thread changes it.';
    END IF;
    SELECT c.type, s.is_local_server, s.id INTO v_type, v_local, v_server
      FROM public.channels c JOIN public.servers s ON s.id = c.server_id
     WHERE c.id = v_thread.channel_id;
    IF v_local IS NOT TRUE THEN
        RAISE EXCEPTION 'FORUM_REMOTE' USING ERRCODE = '42501', HINT = 'A copy''s thread follows its host.';
    END IF;
    IF (p_patch ? 'pinned' OR p_patch ? 'applied_tags') AND v_type IS DISTINCT FROM 15 THEN
        RAISE EXCEPTION 'THREAD_NOT_FORUM_POST' USING ERRCODE = '22023', HINT = 'Only a forum post is pinned or tagged.';
    END IF;

    IF p_patch ? 'name' THEN
        v_name := CASE WHEN jsonb_typeof(p_patch -> 'name') = 'string' THEN left(btrim(p_patch ->> 'name'), 100) END;
        IF COALESCE(v_name, '') = '' THEN
            RAISE EXCEPTION 'Thread name must be 1 to 100 characters' USING ERRCODE = '22023';
        END IF;
        -- As bot_create_thread, for words written now. The notice of a thread opened or erased as
        -- 'Thread' names no starter (messages_thread_created_notice).
        SELECT n.metadata INTO v_notice
          FROM public.messages n
         WHERE n.metadata ->> 'type' = 'thread_created'
           AND n.metadata ->> 'thread_id' = p_thread_id::text
         LIMIT 1;
        SELECT m.metadata #>> '{discord_user,id}' INTO v_message_author
          FROM public.messages m
         WHERE m.id = v_thread.parent_message_id AND m.is_system IS NOT TRUE;
        v_starter := COALESCE(
            CASE WHEN p_patch #>> '{discord_user,id}' ~ '^[0-9]{1,20}$' THEN p_patch #>> '{discord_user,id}' END,
            v_notice #>> '{discord_user,id}');
        IF public.bridge_privacy_hides(v_server, 'discord', v_starter, now())
           OR public.bridge_privacy_hides(v_server, 'discord', v_message_author, now())
           OR (v_starter IS NULL AND v_thread.name = 'Thread' AND v_notice ->> 'bridge_source' = 'discord') THEN
            v_name := 'Thread';
        END IF;
    END IF;

    IF p_patch ? 'applied_tags' THEN
        IF jsonb_typeof(p_patch -> 'applied_tags') <> 'array'
           OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_patch -> 'applied_tags') e
                       WHERE jsonb_typeof(e) <> 'string'
                          OR (e #>> '{}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN
            RAISE EXCEPTION 'applied_tags must be an array of tag ids' USING ERRCODE = '22023';
        END IF;
        SELECT COALESCE(array_agg(a.id ORDER BY a.first), '{}') INTO v_tags
          FROM (SELECT x.id::uuid AS id, min(x.ord) AS first
                  FROM jsonb_array_elements_text(p_patch -> 'applied_tags') WITH ORDINALITY AS x(id, ord)
                 GROUP BY x.id::uuid) a;
        IF cardinality(v_tags) > 5 THEN
            RAISE EXCEPTION 'FORUM_TAG_LIMIT' USING ERRCODE = '22023', HINT = 'A post has at most 5 tags.';
        END IF;
        IF EXISTS (SELECT 1 FROM unnest(v_tags) t(id)
                    WHERE NOT EXISTS (SELECT 1 FROM public.forum_tags ft
                                       WHERE ft.id = t.id AND ft.channel_id = v_thread.channel_id)) THEN
            RAISE EXCEPTION 'FORUM_TAG_UNKNOWN' USING ERRCODE = '22023', HINT = 'A tag is not a tag of this forum.';
        END IF;
    END IF;

    -- MANAGE_THREADS is bit 32, as a member's lock, close, pin or retag of another's thread.
    IF ((p_patch ? 'locked' AND (p_patch ->> 'locked')::boolean IS DISTINCT FROM COALESCE(v_thread.locked, false))
        OR (p_patch ? 'archived' AND (p_patch ->> 'archived')::boolean IS DISTINCT FROM COALESCE(v_thread.archived, false))
        OR (p_patch ? 'pinned' AND (p_patch ->> 'pinned')::boolean IS DISTINCT FROM COALESCE(v_thread.pinned, false))
        OR (p_patch ? 'applied_tags' AND v_tags IS DISTINCT FROM COALESCE(v_thread.applied_tags, '{}')))
       AND (public.bot_channel_bits(p_bot_id, v_thread.channel_id) & 4294967296) = 0 THEN
        RAISE EXCEPTION 'MANAGE_THREADS_REQUIRED' USING ERRCODE = '42501',
            HINT = 'Locking, closing, pinning and tagging a thread take Manage Threads.';
    END IF;

    IF p_patch ? 'name' THEN
        PERFORM set_config('harmony.automod_noted', '[]', true);
        PERFORM set_config('harmony.automod_thread_bot',
            jsonb_build_object('bot_id', p_bot_id,
                               'discord_user', CASE WHEN v_starter IS NOT NULL THEN jsonb_build_object('id', v_starter) END)::text,
            true);
    END IF;
    BEGIN
        IF (p_patch ->> 'pinned')::boolean IS TRUE THEN
            UPDATE public.threads SET pinned = false
             WHERE channel_id = v_thread.channel_id AND pinned AND id <> p_thread_id;
        END IF;

        UPDATE public.threads
           SET name = CASE WHEN p_patch ? 'name' THEN v_name ELSE name END,
               archived = CASE WHEN p_patch ? 'archived' THEN (p_patch ->> 'archived')::boolean ELSE archived END,
               archived_at = CASE
                   WHEN NOT p_patch ? 'archived' THEN archived_at
                   WHEN (p_patch ->> 'archived')::boolean THEN CASE WHEN archived THEN archived_at ELSE now() END
                   ELSE NULL END,
               locked = CASE WHEN p_patch ? 'locked' THEN (p_patch ->> 'locked')::boolean ELSE locked END,
               pinned = CASE WHEN p_patch ? 'pinned' THEN (p_patch ->> 'pinned')::boolean ELSE pinned END,
               applied_tags = CASE WHEN p_patch ? 'applied_tags' THEN v_tags ELSE applied_tags END,
               auto_archive_duration = CASE WHEN p_patch ? 'auto_archive_duration'
                   THEN (p_patch ->> 'auto_archive_duration')::integer ELSE auto_archive_duration END
         WHERE id = p_thread_id;
    EXCEPTION WHEN SQLSTATE 'HF002' THEN
        GET STACKED DIAGNOSTICS v_noted = PG_EXCEPTION_DETAIL;
        PERFORM set_config('harmony.automod_thread_bot', '', true);
        PERFORM public.forum_post_blocked(v_noted::jsonb);
        RETURN NULL;
    END;
    IF p_patch ? 'name' THEN
        PERFORM set_config('harmony.automod_thread_bot', '', true);
        PERFORM set_config('harmony.automod_noted', '', true);
    END IF;
    RETURN p_thread_id;
END;
$$;

COMMENT ON FUNCTION public.bot_update_thread(uuid, uuid, jsonb) IS
    'Change a thread as the Discord bridge that paired it (bot gateway, service role).';
REVOKE ALL ON FUNCTION public.bot_update_thread(uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bot_update_thread(uuid, uuid, jsonb) TO service_role;

-- thread_id carries no foreign key: a discarded post's row outlives its thread.
CREATE TABLE IF NOT EXISTS public.bot_post_starts (
    thread_id uuid PRIMARY KEY,
    bot_id uuid NOT NULL REFERENCES public.bots(id) ON DELETE CASCADE,
    channel_id uuid NOT NULL REFERENCES public.channels(id) ON DELETE CASCADE,
    args jsonb NOT NULL,
    opened_at timestamptz NOT NULL DEFAULT now(),
    discarded_at timestamptz
);

COMMENT ON TABLE public.bot_post_starts IS
    'Forum posts a bot opened whose first message has not arrived, and those discarded without one.';

CREATE INDEX IF NOT EXISTS idx_bot_post_starts_opened
    ON public.bot_post_starts(opened_at) WHERE discarded_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_bot_post_starts_bot ON public.bot_post_starts(bot_id);
CREATE INDEX IF NOT EXISTS idx_bot_post_starts_channel ON public.bot_post_starts(channel_id);

ALTER TABLE public.bot_post_starts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.bot_post_starts FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.bot_post_starts TO service_role;

DROP FUNCTION IF EXISTS public.bot_create_thread(uuid, uuid, text, uuid, text, jsonb, timestamptz, text, uuid[]);

-- As 20261203100002_forum_bot_posts.sql, with p_auto_archive_duration: a bridged thread keeps its
-- Discord thread's.
CREATE OR REPLACE FUNCTION public.bot_create_thread(
    p_bot_id uuid,
    p_channel_id uuid,
    p_name text,
    p_parent_message_id uuid DEFAULT NULL,
    p_discord_thread_id text DEFAULT NULL,
    p_discord_user jsonb DEFAULT NULL,
    p_created_at timestamptz DEFAULT NULL,
    p_starter_discord_user_id text DEFAULT NULL,
    p_applied_tags uuid[] DEFAULT NULL,
    p_auto_archive_duration integer DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_server_id uuid;
    v_type smallint;
    v_tags uuid[] := '{}';
    v_bridge_id uuid;
    v_name text := left(btrim(coalesce(p_name, '')), 100);
    v_thread_id uuid;
    v_parent record;
    v_notice_id uuid;
    v_notice jsonb;
    v_opted boolean;
    v_withheld boolean;
    v_starter_author text;
    v_starter_at timestamptz;
    v_noted text;
BEGIN
    IF p_bot_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.bots WHERE id = p_bot_id) THEN
        RAISE EXCEPTION 'Bot not found' USING ERRCODE = 'P0002';
    END IF;

    SELECT c.server_id, c.type INTO v_server_id, v_type FROM public.channels c WHERE c.id = p_channel_id;
    IF v_server_id IS NULL THEN
        RAISE EXCEPTION 'Channel not found' USING ERRCODE = 'P0002';
    END IF;

    IF v_name = '' THEN
        RAISE EXCEPTION 'Thread name must be 1 to 100 characters' USING ERRCODE = '22023';
    END IF;
    IF p_auto_archive_duration IS NOT NULL AND p_auto_archive_duration NOT IN (60, 1440, 4320, 10080) THEN
        RAISE EXCEPTION 'auto_archive_duration must be 60, 1440, 4320 or 10080' USING ERRCODE = '22023';
    END IF;

    -- A forum post opens without a parent message. A bridged post takes the forum's tags its
    -- platform applied; another bot's post takes unmoderated tags and meets require_tag.
    IF v_type = 15 THEN
        IF p_parent_message_id IS NOT NULL THEN
            RAISE EXCEPTION 'A forum post opens without a parent message' USING ERRCODE = '22023';
        END IF;
        IF p_discord_thread_id IS NULL THEN
            v_tags := public.forum_post_tags_checked(p_channel_id, NULL, v_server_id, p_applied_tags, '{}');
        ELSE
            v_tags := COALESCE(p_applied_tags[1:5], '{}');
        END IF;
    END IF;

    IF p_discord_thread_id IS NOT NULL THEN
        IF p_discord_thread_id !~ '^[0-9]{1,20}$' THEN
            RAISE EXCEPTION 'Invalid Discord thread id' USING ERRCODE = '22023';
        END IF;
        SELECT b.id INTO v_bridge_id
          FROM public.discord_bridges b
         WHERE b.server_id = v_server_id AND b.bot_id = p_bot_id;
        IF v_bridge_id IS NULL THEN
            RAISE EXCEPTION 'The bot runs no bridge on this server' USING ERRCODE = '42501';
        END IF;
        PERFORM pg_advisory_xact_lock(hashtext('bridge_thread:' || v_bridge_id::text || ':' || p_discord_thread_id));
        SELECT bt.thread_id INTO v_thread_id
          FROM public.discord_bridge_threads bt
         WHERE bt.bridge_id = v_bridge_id AND bt.discord_thread_id = p_discord_thread_id;
        IF v_thread_id IS NOT NULL THEN
            RETURN v_thread_id;
        END IF;
    END IF;

    -- An opted-out author's thread is created, so the replies of others arrive; its title is
    -- the author's text and is not copied. Nor is a title from before the author's last opt-in.
    v_opted := jsonb_typeof(p_discord_user) = 'object'
               AND public.bridge_privacy_hides(v_server_id, 'discord', p_discord_user->>'id', LEAST(p_created_at, now()));
    -- Discord titles a thread on a message from the message: its author's opt-out holds too. The
    -- bridged message names its author; one the bridge left out is named by the bridge, and was
    -- written when the thread's id (the message's) says.
    IF p_parent_message_id IS NOT NULL THEN
        SELECT m.metadata #>> '{discord_user,id}', m.created_at INTO v_starter_author, v_starter_at
          FROM public.messages m
         WHERE m.id = p_parent_message_id;
    ELSIF p_discord_thread_id IS NOT NULL AND p_starter_discord_user_id ~ '^[0-9]{1,20}$' THEN
        v_starter_author := p_starter_discord_user_id;
        v_starter_at := to_timestamp(((floor(p_discord_thread_id::numeric / 4194304) + 1420070400000) / 1000)::double precision);
    END IF;
    v_withheld := v_opted OR public.bridge_privacy_hides(v_server_id, 'discord', v_starter_author, v_starter_at);
    IF v_withheld THEN
        v_name := 'Thread';
    END IF;

    v_notice := jsonb_build_object('type', 'thread_created', 'actor_bot_id', p_bot_id,
                                   'thread_name', v_name, 'bridge_source', 'discord');
    -- The Discord member who started the thread names the notice (messageAuthor.ts discord_user).
    -- An opted-out author is left off: the notice, the thread and its replies still arrive.
    IF jsonb_typeof(p_discord_user) = 'object' AND p_discord_user->>'id' ~ '^[0-9]{1,20}$' AND NOT v_opted THEN
        v_notice := v_notice || jsonb_build_object('discord_user', jsonb_strip_nulls(jsonb_build_object(
            'id', p_discord_user->>'id',
            'username', left(p_discord_user->>'username', 100),
            'display_name', left(p_discord_user->>'display_name', 100),
            'avatar_url', CASE WHEN p_discord_user->>'avatar_url' ~ '^https://' THEN left(p_discord_user->>'avatar_url', 2048) END)));
    END IF;

    PERFORM set_config('harmony.automod_noted', '[]', true);
    PERFORM set_config('harmony.automod_thread_bot',
        jsonb_build_object('bot_id', p_bot_id, 'discord_user', v_notice -> 'discord_user')::text, true);
    -- A bridged thread whose title AutoMod blocks opens as 'Thread', unjudged, after the match is
    -- recorded: its Discord replies still arrive, each judged as a message.
    <<attempt>>
    LOOP
    BEGIN
        IF p_parent_message_id IS NOT NULL THEN
            SELECT m.id, m.channel_id, m.user_id, m.thread_id, m.is_system
              INTO v_parent
              FROM public.messages m
             WHERE m.id = p_parent_message_id;
            IF NOT FOUND OR v_parent.channel_id IS DISTINCT FROM p_channel_id OR v_parent.thread_id IS NOT NULL THEN
                RAISE EXCEPTION 'Message not found in this channel' USING ERRCODE = 'P0002';
            END IF;

            -- One thread per message, as create_thread; an existing one is paired and returned.
            PERFORM pg_advisory_xact_lock(hashtext('create_thread:' || p_parent_message_id::text));
            SELECT t.id INTO v_thread_id FROM public.threads t WHERE t.parent_message_id = p_parent_message_id;

            IF v_thread_id IS NULL THEN
                INSERT INTO public.threads (channel_id, parent_message_id, name, created_by, auto_archive_duration)
                VALUES (p_channel_id, p_parent_message_id, v_name, NULL, COALESCE(p_auto_archive_duration, 1440))
                RETURNING id INTO v_thread_id;

                INSERT INTO public.thread_members (thread_id, user_id)
                SELECT v_thread_id, v_parent.user_id
                 WHERE v_parent.user_id IS NOT NULL
                   AND public.can_view_channel(v_parent.user_id, p_channel_id)
                ON CONFLICT (thread_id, user_id) DO NOTHING;

                UPDATE public.threads
                   SET member_count = (SELECT count(*) FROM public.thread_members WHERE thread_id = v_thread_id)
                 WHERE id = v_thread_id;

                INSERT INTO public.messages (channel_id, content, is_system, metadata)
                VALUES (p_channel_id,
                        '[{"type": "text", "text": "started a thread"}]'::jsonb, true,
                        v_notice || jsonb_build_object('thread_id', v_thread_id));
            END IF;
        ELSE
            -- harmony.post_start_thread_id: the id a reopened post keeps (bot_reopen_post_start).
            v_thread_id := COALESCE(NULLIF(current_setting('harmony.post_start_thread_id', true), '')::uuid, gen_random_uuid());
            INSERT INTO public.messages (channel_id, content, is_system, metadata)
            VALUES (p_channel_id,
                    '[{"type": "text", "text": "started a thread"}]'::jsonb, true,
                    v_notice || jsonb_build_object('thread_id', v_thread_id, 'standalone', true))
            RETURNING id INTO v_notice_id;

            PERFORM set_config('harmony.forum_post_open', 'on', true);
            INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by, auto_archive_duration, applied_tags)
            VALUES (v_thread_id, p_channel_id, v_notice_id, v_name, NULL, COALESCE(p_auto_archive_duration, 1440), v_tags);
            PERFORM set_config('harmony.forum_post_open', '', true);

            -- A post awaits its first message. A withheld title keeps neither the title nor its author.
            IF v_type = 15 THEN
                INSERT INTO public.bot_post_starts (thread_id, bot_id, channel_id, args)
                VALUES (v_thread_id, p_bot_id, p_channel_id, jsonb_strip_nulls(jsonb_build_object(
                    'name', v_name,
                    'discord_thread_id', p_discord_thread_id,
                    'discord_user', CASE WHEN NOT v_withheld THEN v_notice -> 'discord_user' END,
                    'starter_discord_user_id', CASE WHEN NOT v_withheld THEN p_starter_discord_user_id END,
                    'created_at', p_created_at,
                    'applied_tags', to_jsonb(v_tags),
                    'auto_archive_duration', p_auto_archive_duration)))
                ON CONFLICT (thread_id) DO UPDATE SET args = EXCLUDED.args, opened_at = now(), discarded_at = NULL;
            END IF;
        END IF;

        IF v_bridge_id IS NOT NULL THEN
            INSERT INTO public.discord_bridge_threads (thread_id, bridge_id, discord_thread_id)
            VALUES (v_thread_id, v_bridge_id, p_discord_thread_id)
            ON CONFLICT (thread_id) DO NOTHING;
        END IF;
        EXIT attempt;
    EXCEPTION WHEN SQLSTATE 'HF002' THEN
        GET STACKED DIAGNOSTICS v_noted = PG_EXCEPTION_DETAIL;
        PERFORM set_config('harmony.automod_thread_bot', '', true);
        PERFORM public.forum_post_blocked(v_noted::jsonb);
        IF p_discord_thread_id IS NULL THEN
            RETURN NULL;
        END IF;
        v_name := 'Thread';
        v_notice := v_notice || jsonb_build_object('thread_name', v_name);
    END;
    END LOOP;
    PERFORM set_config('harmony.automod_thread_bot', '', true);
    PERFORM set_config('harmony.automod_noted', '', true);

    RETURN v_thread_id;
END;
$$;
COMMENT ON FUNCTION public.bot_create_thread(uuid, uuid, text, uuid, text, jsonb, timestamptz, text, uuid[], integer) IS
    'Create a thread as a bot (bot gateway, service role); permissions are checked by the gateway.';

REVOKE ALL ON FUNCTION public.bot_create_thread(uuid, uuid, text, uuid, text, jsonb, timestamptz, text, uuid[], integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bot_create_thread(uuid, uuid, text, uuid, text, jsonb, timestamptz, text, uuid[], integer) TO service_role;

-- True: the post of the bot_post_starts row went, with its notice, and the row is kept as
-- discarded, with the post's title, tags and archive duration as they were, which reopening
-- restores. False: the post holds a message, is gone, or is locked, closed or pinned, which
-- reopening would undo, and the row went; such a post stays. The thread's row lock waits for a
-- message insert in flight (messages.thread_id's key share), as delete_emptied_thread.
CREATE OR REPLACE FUNCTION public.post_start_discard(p_thread_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_thread public.threads%ROWTYPE;
BEGIN
    SELECT * INTO v_thread FROM public.threads t WHERE t.id = p_thread_id FOR UPDATE;
    IF FOUND AND v_thread.locked IS NOT TRUE AND v_thread.archived IS NOT TRUE AND v_thread.pinned IS NOT TRUE
       AND NOT EXISTS (SELECT 1 FROM public.messages m
                        WHERE m.thread_id = p_thread_id AND m.is_system IS NOT TRUE) THEN
        -- The thread goes with its notice (threads_parent_message_id_fkey): a cascade, which
        -- discord_bridge_note_thread_deleted does not record as a person's delete.
        DELETE FROM public.messages m
         WHERE m.id = v_thread.parent_message_id AND m.is_system IS TRUE
           AND m.metadata ->> 'type' = 'thread_created';
        IF NOT EXISTS (SELECT 1 FROM public.threads t WHERE t.id = p_thread_id) THEN
            UPDATE public.bot_post_starts s
               SET discarded_at = now(),
                   args = s.args || jsonb_build_object(
                       'name', v_thread.name,
                       'applied_tags', to_jsonb(v_thread.applied_tags),
                       'auto_archive_duration', v_thread.auto_archive_duration)
             WHERE s.thread_id = p_thread_id;
            RETURN true;
        END IF;
    END IF;
    DELETE FROM public.bot_post_starts WHERE thread_id = p_thread_id;
    RETURN false;
END;
$$;

REVOKE ALL ON FUNCTION public.post_start_discard(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.bot_discard_post_start(p_bot_id uuid, p_thread_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    PERFORM 1 FROM public.bot_post_starts s
      WHERE s.thread_id = p_thread_id AND s.bot_id = p_bot_id AND s.discarded_at IS NULL
        FOR UPDATE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    RETURN public.post_start_discard(p_thread_id);
END;
$$;

COMMENT ON FUNCTION public.bot_discard_post_start(uuid, uuid) IS
    'Remove a forum post the bot opened that holds no message (bot gateway, service role).';
REVOKE ALL ON FUNCTION public.bot_discard_post_start(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bot_discard_post_start(uuid, uuid) TO service_role;

-- NULL without a discarded post of the bot under p_thread_id in the channel. bot_create_thread
-- judges the title again; a Discord thread paired since answers its thread.
CREATE OR REPLACE FUNCTION public.bot_reopen_post_start(p_bot_id uuid, p_channel_id uuid, p_thread_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_args jsonb;
    v_thread_id uuid;
BEGIN
    SELECT s.args INTO v_args
      FROM public.bot_post_starts s
     WHERE s.thread_id = p_thread_id AND s.bot_id = p_bot_id AND s.channel_id = p_channel_id
       AND s.discarded_at IS NOT NULL
       FOR UPDATE;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    PERFORM set_config('harmony.post_start_thread_id', p_thread_id::text, true);
    v_thread_id := public.bot_create_thread(
        p_bot_id, p_channel_id, v_args ->> 'name', NULL,
        v_args ->> 'discord_thread_id', v_args -> 'discord_user', (v_args ->> 'created_at')::timestamptz,
        v_args ->> 'starter_discord_user_id',
        ARRAY(SELECT jsonb_array_elements_text(v_args -> 'applied_tags'))::uuid[],
        (v_args ->> 'auto_archive_duration')::integer);
    PERFORM set_config('harmony.post_start_thread_id', '', true);
    RETURN v_thread_id;
END;
$$;

COMMENT ON FUNCTION public.bot_reopen_post_start(uuid, uuid, uuid) IS
    'Open again, under its id, a forum post of the bot that was discarded without a message (bot gateway, service role).';
REVOKE ALL ON FUNCTION public.bot_reopen_post_start(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bot_reopen_post_start(uuid, uuid, uuid) TO service_role;

-- Returns the number of posts discarded. At most 500 rows a call, oldest first.
CREATE OR REPLACE FUNCTION public.bot_sweep_post_starts(p_grace_seconds integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_thread_id uuid;
    v_discarded integer := 0;
BEGIN
    FOR v_thread_id IN
        SELECT s.thread_id
          FROM public.bot_post_starts s
         WHERE s.discarded_at IS NULL
           AND s.opened_at < now() - make_interval(secs => GREATEST(COALESCE(p_grace_seconds, 0), 0))
         ORDER BY s.opened_at
         LIMIT 500
           FOR UPDATE SKIP LOCKED
    LOOP
        IF public.post_start_discard(v_thread_id) THEN
            v_discarded := v_discarded + 1;
        END IF;
    END LOOP;

    DELETE FROM public.bot_post_starts s WHERE s.discarded_at < now() - interval '30 days';

    UPDATE public.bot_post_starts s
       SET args = (s.args - 'discord_user' - 'starter_discord_user_id') || jsonb_build_object('name', 'Thread')
      FROM public.channels c
     WHERE c.id = s.channel_id
       AND (s.args ? 'discord_user' OR s.args ? 'starter_discord_user_id')
       AND (public.bridge_privacy_hides(c.server_id, 'discord', s.args #>> '{discord_user,id}',
                                        COALESCE((s.args ->> 'created_at')::timestamptz, s.opened_at))
            OR public.bridge_privacy_hides(c.server_id, 'discord', s.args ->> 'starter_discord_user_id', s.opened_at));

    RETURN v_discarded;
END;
$$;

COMMENT ON FUNCTION public.bot_sweep_post_starts(integer) IS
    'Discard the forum posts bots opened p_grace_seconds ago that still hold no message (bot gateway, service role).';
REVOKE ALL ON FUNCTION public.bot_sweep_post_starts(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bot_sweep_post_starts(integer) TO service_role;

-- Raises unless p_channel_id is a forum of a server hosted here that a bridge of p_bot_id pairs, and
-- the bot is installed with manage_channels and holds MANAGE_CHANNELS there (botManagesChannel).
CREATE OR REPLACE FUNCTION public.bridge_forum_checked(p_bot_id uuid, p_channel_id uuid)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_type smallint;
    v_local boolean;
BEGIN
    SELECT c.type, s.is_local_server INTO v_type, v_local
      FROM public.channels c JOIN public.servers s ON s.id = c.server_id
     WHERE c.id = p_channel_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Channel not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_type IS DISTINCT FROM 15 THEN
        RAISE EXCEPTION 'Channel is not a forum' USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (SELECT 1
                     FROM public.discord_bridge_channels bc
                     JOIN public.discord_bridges b ON b.id = bc.bridge_id
                    WHERE bc.harmony_channel_id = p_channel_id AND b.bot_id = p_bot_id) THEN
        RAISE EXCEPTION 'BRIDGE_CHANNEL_NOT_PAIRED' USING ERRCODE = '42501',
            HINT = 'Only a bridge that pairs the forum changes its tags.';
    END IF;
    IF v_local IS NOT TRUE THEN
        RAISE EXCEPTION 'FORUM_REMOTE' USING ERRCODE = '42501', HINT = 'A copy''s forum follows its host.';
    END IF;
    -- MANAGE_CHANNELS is bit 2, as save_forum_tags.
    IF NOT EXISTS (SELECT 1
                     FROM public.bot_server_permissions i
                     JOIN public.channels c ON c.server_id = i.server_id
                    WHERE c.id = p_channel_id AND i.bot_id = p_bot_id AND i.is_active IS TRUE
                      AND to_jsonb(i) -> 'manage_channels' = 'true'::jsonb)
       OR (public.bot_channel_bits(p_bot_id, p_channel_id) & 4) = 0 THEN
        RAISE EXCEPTION 'MANAGE_CHANNELS_REQUIRED' USING ERRCODE = '42501',
            HINT = 'A forum''s settings and tags take Manage Channels.';
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.bridge_forum_checked(uuid, uuid) FROM PUBLIC, anon, authenticated;

-- p_tag_id NULL creates the tag (name required, position last); otherwise changes the fields p_tag
-- holds: name, emoji (a unicode emoji or null; replaces a server emoji), moderated.
CREATE OR REPLACE FUNCTION public.bot_save_forum_tag(p_bot_id uuid, p_channel_id uuid, p_tag_id uuid, p_tag jsonb)
RETURNS public.forum_tags
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_key text;
    v_name text;
    v_emoji text;
    v_row public.forum_tags;
BEGIN
    IF p_tag IS NULL OR jsonb_typeof(p_tag) <> 'object' THEN
        RAISE EXCEPTION 'p_tag must be an object' USING ERRCODE = '22023';
    END IF;
    FOR v_key IN SELECT jsonb_object_keys(p_tag) LOOP
        IF v_key NOT IN ('name', 'emoji', 'moderated') THEN
            RAISE EXCEPTION 'Unknown tag field %', v_key USING ERRCODE = '22023';
        END IF;
    END LOOP;
    IF p_tag ? 'moderated' AND jsonb_typeof(p_tag -> 'moderated') <> 'boolean' THEN
        RAISE EXCEPTION 'moderated must be a boolean' USING ERRCODE = '22023';
    END IF;

    PERFORM public.bridge_forum_checked(p_bot_id, p_channel_id);
    PERFORM pg_advisory_xact_lock(hashtext('forum_tags:' || p_channel_id::text));

    IF p_tag_id IS NULL AND NOT p_tag ? 'name' THEN
        RAISE EXCEPTION 'FORUM_TAG_NAME' USING ERRCODE = '22023', HINT = 'A tag name is 1 to 20 characters.';
    END IF;
    IF p_tag ? 'name' THEN
        v_name := CASE WHEN jsonb_typeof(p_tag -> 'name') = 'string'
                       THEN public.sanitize_profile_string(p_tag ->> 'name', 20, false) END;
        IF COALESCE(v_name, '') = '' THEN
            RAISE EXCEPTION 'FORUM_TAG_NAME' USING ERRCODE = '22023', HINT = 'A tag name is 1 to 20 characters.';
        END IF;
        IF EXISTS (SELECT 1 FROM public.forum_tags ft
                    WHERE ft.channel_id = p_channel_id AND lower(ft.name) = lower(v_name)
                      AND ft.id IS DISTINCT FROM p_tag_id) THEN
            RAISE EXCEPTION 'FORUM_TAG_DUPLICATE' USING ERRCODE = '22023', HINT = 'Two tags have the same name.';
        END IF;
    END IF;
    IF p_tag ? 'emoji' THEN
        IF jsonb_typeof(p_tag -> 'emoji') NOT IN ('string', 'null') THEN
            RAISE EXCEPTION 'FORUM_TAG_EMOJI' USING ERRCODE = '22023', HINT = 'A tag emoji is a unicode emoji.';
        END IF;
        v_emoji := NULLIF(btrim(COALESCE(p_tag ->> 'emoji', '')), '');
        IF v_emoji IS NOT NULL AND (char_length(v_emoji) > 64 OR v_emoji ~ '\s') THEN
            RAISE EXCEPTION 'FORUM_TAG_EMOJI' USING ERRCODE = '22023', HINT = 'A tag emoji is a unicode emoji.';
        END IF;
    END IF;

    IF p_tag_id IS NULL THEN
        IF (SELECT count(*) FROM public.forum_tags ft WHERE ft.channel_id = p_channel_id) >= 20 THEN
            RAISE EXCEPTION 'FORUM_TAGS_LIMIT' USING ERRCODE = '22023', HINT = 'A forum has at most 20 tags.';
        END IF;
        INSERT INTO public.forum_tags (channel_id, name, emoji, moderated, position)
        VALUES (p_channel_id, v_name, v_emoji, COALESCE((p_tag ->> 'moderated')::boolean, false),
                COALESCE((SELECT max(ft.position) + 1 FROM public.forum_tags ft WHERE ft.channel_id = p_channel_id), 0))
        RETURNING * INTO v_row;
    ELSE
        UPDATE public.forum_tags
           SET name = CASE WHEN p_tag ? 'name' THEN v_name ELSE name END,
               emoji = CASE WHEN p_tag ? 'emoji' THEN v_emoji ELSE emoji END,
               emoji_id = CASE WHEN p_tag ? 'emoji' THEN NULL ELSE emoji_id END,
               moderated = CASE WHEN p_tag ? 'moderated' THEN (p_tag ->> 'moderated')::boolean ELSE moderated END
         WHERE id = p_tag_id AND channel_id = p_channel_id
        RETURNING * INTO v_row;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Tag not found' USING ERRCODE = 'P0002';
        END IF;
    END IF;

    PERFORM public.forum_changed(p_channel_id);
    RETURN v_row;
END;
$$;

COMMENT ON FUNCTION public.bot_save_forum_tag(uuid, uuid, uuid, jsonb) IS
    'Create or change a forum tag as a Discord bridge pairing the forum (bot gateway, service role).';
REVOKE ALL ON FUNCTION public.bot_save_forum_tag(uuid, uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bot_save_forum_tag(uuid, uuid, uuid, jsonb) TO service_role;

-- True when the tag was there; posts carrying it lose it (forum_tag_deleted).
CREATE OR REPLACE FUNCTION public.bot_delete_forum_tag(p_bot_id uuid, p_channel_id uuid, p_tag_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    PERFORM public.bridge_forum_checked(p_bot_id, p_channel_id);
    PERFORM pg_advisory_xact_lock(hashtext('forum_tags:' || p_channel_id::text));
    DELETE FROM public.forum_tags WHERE id = p_tag_id AND channel_id = p_channel_id;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    PERFORM public.forum_changed(p_channel_id);
    RETURN true;
END;
$$;

COMMENT ON FUNCTION public.bot_delete_forum_tag(uuid, uuid, uuid) IS
    'Delete a forum tag as a Discord bridge pairing the forum (bot gateway, service role).';
REVOKE ALL ON FUNCTION public.bot_delete_forum_tag(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bot_delete_forum_tag(uuid, uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.bot_update_forum_settings(p_bot_id uuid, p_channel_id uuid, p_settings jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_key text;
    v_emoji text;
BEGIN
    IF p_settings IS NULL OR jsonb_typeof(p_settings) <> 'object' THEN
        RAISE EXCEPTION 'FORUM_SETTING_INVALID' USING ERRCODE = '22023', HINT = 'Settings are an object.';
    END IF;
    FOR v_key IN SELECT jsonb_object_keys(p_settings) LOOP
        IF NOT (
            (v_key = 'require_tag' AND jsonb_typeof(p_settings -> v_key) = 'boolean')
            OR (v_key = 'default_sort' AND p_settings ->> v_key IN ('activity', 'creation'))
            OR (v_key = 'default_layout' AND p_settings ->> v_key IN ('list', 'gallery'))
            OR (v_key = 'default_reaction_emoji' AND jsonb_typeof(p_settings -> v_key) IN ('string', 'null'))) THEN
            RAISE EXCEPTION 'FORUM_SETTING_INVALID' USING ERRCODE = '22023',
                HINT = format('%s is not a forum setting or not a value it takes.', v_key);
        END IF;
    END LOOP;
    IF p_settings ? 'default_reaction_emoji' THEN
        v_emoji := NULLIF(btrim(COALESCE(p_settings ->> 'default_reaction_emoji', '')), '');
        IF v_emoji IS NOT NULL AND (char_length(v_emoji) > 64 OR v_emoji ~ '\s') THEN
            RAISE EXCEPTION 'FORUM_SETTING_INVALID' USING ERRCODE = '22023',
                HINT = 'default_reaction_emoji is not a unicode emoji.';
        END IF;
    END IF;

    PERFORM public.bridge_forum_checked(p_bot_id, p_channel_id);

    UPDATE public.forum_settings
       SET require_tag = CASE WHEN p_settings ? 'require_tag' THEN (p_settings ->> 'require_tag')::boolean ELSE require_tag END,
           default_sort = COALESCE(p_settings ->> 'default_sort', default_sort),
           default_layout = COALESCE(p_settings ->> 'default_layout', default_layout),
           default_reaction_emoji = CASE WHEN p_settings ? 'default_reaction_emoji' THEN v_emoji ELSE default_reaction_emoji END,
           default_reaction_emoji_id = CASE WHEN p_settings ? 'default_reaction_emoji' THEN NULL ELSE default_reaction_emoji_id END
     WHERE channel_id = p_channel_id;
    PERFORM public.forum_changed(p_channel_id);
END;
$$;

COMMENT ON FUNCTION public.bot_update_forum_settings(uuid, uuid, jsonb) IS
    'Set a forum''s settings as a Discord bridge pairing the forum (bot gateway, service role).';
REVOKE ALL ON FUNCTION public.bot_update_forum_settings(uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bot_update_forum_settings(uuid, uuid, jsonb) TO service_role;

-- As 20261123300004_bridge_thread_titles.sql, with applied_tags, pinned, auto_archive_duration and
-- last_active_at.
CREATE OR REPLACE FUNCTION public.bridge_import_thread(p_bot_id uuid, p_import_id uuid, p_thread jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_job public.discord_bridge_imports;
    v_did text := p_thread ->> 'discord_thread_id';
    v_name text := left(btrim(COALESCE(p_thread ->> 'name', '')), 100);
    v_created timestamptz;
    v_starter text := NULLIF(p_thread ->> 'starter_discord_message_id', '');
    v_user jsonb := p_thread -> 'discord_user';
    v_archived boolean := COALESCE((p_thread ->> 'archived')::boolean, false);
    v_locked boolean := COALESCE((p_thread ->> 'locked')::boolean, false);
    v_pinned boolean := COALESCE((p_thread ->> 'pinned')::boolean, false);
    v_duration integer := 1440;
    v_active timestamptz;
    v_tags uuid[] := '{}';
    v_parent uuid;
    v_thread_id uuid;
    v_notice_id uuid;
    v_notice jsonb;
    v_opted boolean;
    v_server uuid;
    v_starter_author text;
    v_starter_at timestamptz;
BEGIN
    v_job := public.bridge_import_guard(p_bot_id, p_import_id);
    IF v_job.state <> 'running' THEN
        RETURN NULL;
    END IF;
    IF p_thread IS NULL OR jsonb_typeof(p_thread) <> 'object' OR v_did IS NULL OR v_did !~ '^[0-9]{1,20}$'
       OR (p_thread ->> 'created_at') IS NULL THEN
        RAISE EXCEPTION 'invalid_thread' USING ERRCODE = '22023', DETAIL = COALESCE(v_did, '');
    END IF;
    IF v_name = '' THEN
        RAISE EXCEPTION 'Thread name must be 1 to 100 characters' USING ERRCODE = '22023';
    END IF;
    IF p_thread ? 'applied_tags' THEN
        IF jsonb_typeof(p_thread -> 'applied_tags') <> 'array'
           OR jsonb_array_length(p_thread -> 'applied_tags') > 5
           OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_thread -> 'applied_tags') e
                       WHERE jsonb_typeof(e) <> 'string'
                          OR (e #>> '{}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN
            RAISE EXCEPTION 'invalid_thread' USING ERRCODE = '22023', DETAIL = v_did;
        END IF;
        SELECT COALESCE(array_agg(a.id ORDER BY a.first), '{}') INTO v_tags
          FROM (SELECT x.id::uuid AS id, min(x.ord) AS first
                  FROM jsonb_array_elements_text(p_thread -> 'applied_tags') WITH ORDINALITY AS x(id, ord)
                 GROUP BY x.id::uuid) a;
    END IF;
    IF p_thread ? 'auto_archive_duration' THEN
        IF jsonb_typeof(p_thread -> 'auto_archive_duration') <> 'number'
           OR (p_thread ->> 'auto_archive_duration') <> ALL (ARRAY['60', '1440', '4320', '10080']) THEN
            RAISE EXCEPTION 'invalid_thread' USING ERRCODE = '22023', DETAIL = v_did;
        END IF;
        v_duration := (p_thread ->> 'auto_archive_duration')::integer;
    END IF;
    v_created := LEAST((p_thread ->> 'created_at')::timestamptz, now());
    -- An open thread idles from its last activity on Discord (last message or reopen), not from its
    -- newest imported message: auto_archive_threads() and the client's expiry check read
    -- last_message_at, which thread_message_handler leaves as set during an import.
    IF NOT v_archived AND jsonb_typeof(p_thread -> 'last_active_at') = 'string' THEN
        v_active := GREATEST(v_created, LEAST((p_thread ->> 'last_active_at')::timestamptz, now()));
    END IF;

    PERFORM set_config('harmony.history_import', 'true', true);

    PERFORM pg_advisory_xact_lock(hashtext('bridge_thread:' || v_job.bridge_id::text || ':' || v_did));
    SELECT bt.thread_id INTO v_thread_id
      FROM public.discord_bridge_threads bt
     WHERE bt.bridge_id = v_job.bridge_id AND bt.discord_thread_id = v_did;
    IF v_thread_id IS NOT NULL THEN
        RETURN v_thread_id;
    END IF;

    -- A person deleted the Harmony thread: it stays deleted.
    IF EXISTS (SELECT 1 FROM public.discord_bridge_deleted_threads d
                WHERE d.bridge_id = v_job.bridge_id AND d.discord_thread_id = v_did) THEN
        RAISE EXCEPTION 'thread_deleted' USING ERRCODE = '55000', DETAIL = v_did;
    END IF;

    IF v_starter IS NOT NULL THEN
        SELECT m.id, m.metadata #>> '{discord_user,id}', m.created_at INTO v_parent, v_starter_author, v_starter_at
          FROM public.messages m
         WHERE m.channel_id = v_job.harmony_channel_id
           AND m.metadata ? 'discord_message_id'
           AND m.metadata ->> 'discord_message_id' = v_starter
           AND m.is_deleted IS NOT TRUE
           AND m.thread_id IS NULL;
        -- A starter the import left out is named by the bridge; the message id says when it was written.
        IF v_parent IS NULL AND v_starter ~ '^[0-9]{1,20}$'
           AND (p_thread ->> 'starter_discord_user_id') ~ '^[0-9]{1,20}$' THEN
            v_starter_author := p_thread ->> 'starter_discord_user_id';
            v_starter_at := to_timestamp(((floor(v_starter::numeric / 4194304) + 1420070400000) / 1000)::double precision);
        END IF;
    END IF;

    -- The title is the author's text: the thread of an opted-out author, or one started before its
    -- author's last opt-in, is imported under a plain name. Discord titles a thread on a message
    -- from the message, so the same holds for the message's author.
    SELECT b.server_id INTO v_server FROM public.discord_bridges b WHERE b.id = v_job.bridge_id;
    v_opted := jsonb_typeof(v_user) = 'object'
               AND public.bridge_privacy_hides(v_server, 'discord', v_user ->> 'id', v_created);
    IF v_opted OR public.bridge_privacy_hides(v_server, 'discord', v_starter_author, v_starter_at) THEN
        v_name := 'Thread';
    END IF;

    v_notice := jsonb_build_object('type', 'thread_created', 'actor_bot_id', p_bot_id, 'thread_name', v_name,
                                   'bridge_source', 'discord', 'history_import', true, 'created_via', 'history_import');
    IF jsonb_typeof(v_user) = 'object' AND v_user ->> 'id' ~ '^[0-9]{1,20}$' AND NOT v_opted THEN
        v_notice := v_notice || jsonb_build_object('discord_user', jsonb_strip_nulls(jsonb_build_object(
            'id', v_user ->> 'id',
            'username', left(v_user ->> 'username', 100),
            'display_name', left(v_user ->> 'display_name', 100),
            'avatar_url', CASE WHEN v_user ->> 'avatar_url' ~ '^https://' THEN left(v_user ->> 'avatar_url', 2048) END)));
    END IF;

    IF v_parent IS NOT NULL THEN
        -- One thread per message; an existing one is paired and returned.
        PERFORM pg_advisory_xact_lock(hashtext('create_thread:' || v_parent::text));
        SELECT t.id INTO v_thread_id FROM public.threads t WHERE t.parent_message_id = v_parent;

        IF v_thread_id IS NULL THEN
            INSERT INTO public.threads (channel_id, parent_message_id, name, created_by, auto_archive_duration,
                                        created_at, updated_at, archived, archived_at, locked, applied_tags,
                                        last_message_at)
            VALUES (v_job.harmony_channel_id, v_parent, v_name, NULL, v_duration, v_created, v_created,
                    v_archived, CASE WHEN v_archived THEN v_created END, v_locked, v_tags, v_active)
            RETURNING id INTO v_thread_id;

            -- A system row has no author (messages_system_authorless); the bot is in metadata.
            INSERT INTO public.messages (created_at, channel_id, content, is_system, metadata)
            VALUES (v_created, v_job.harmony_channel_id,
                    '[{"type": "text", "text": "started a thread"}]'::jsonb, true,
                    v_notice || jsonb_build_object('thread_id', v_thread_id));
        END IF;
    ELSE
        v_thread_id := gen_random_uuid();
        INSERT INTO public.messages (created_at, channel_id, content, is_system, metadata)
        VALUES (v_created, v_job.harmony_channel_id,
                '[{"type": "text", "text": "started a thread"}]'::jsonb, true,
                v_notice || jsonb_build_object('thread_id', v_thread_id, 'standalone', true))
        RETURNING id INTO v_notice_id;

        INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by, auto_archive_duration,
                                    created_at, updated_at, archived, archived_at, locked, applied_tags,
                                    last_message_at)
        VALUES (v_thread_id, v_job.harmony_channel_id, v_notice_id, v_name, NULL, v_duration, v_created, v_created,
                v_archived, CASE WHEN v_archived THEN v_created END, v_locked, v_tags, v_active);
    END IF;

    -- A forum pins one post: Discord's pinned post takes the pin (a_threads_forum_rules leaves a
    -- thread outside a forum unpinned), for a bot holding MANAGE_THREADS (bit 32) in the forum.
    IF v_pinned AND (public.bot_channel_bits(p_bot_id, v_job.harmony_channel_id) & 4294967296) <> 0 THEN
        UPDATE public.threads SET pinned = false
         WHERE channel_id = v_job.harmony_channel_id AND pinned AND id <> v_thread_id;
        UPDATE public.threads SET pinned = true WHERE id = v_thread_id;
    END IF;

    INSERT INTO public.discord_bridge_threads (thread_id, bridge_id, discord_thread_id)
    VALUES (v_thread_id, v_job.bridge_id, v_did)
    ON CONFLICT (thread_id) DO NOTHING;

    RETURN v_thread_id;
END;
$$;

COMMIT;

-- The policy, in a transaction of its own, created when absent: a policy statement locks
-- supautils' auth, realtime and storage tables to COMMIT (20261203100001).
BEGIN;

SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.bot_post_starts'::regclass
                                              AND polname = 'bot_post_starts_service_role') THEN
        CREATE POLICY bot_post_starts_service_role ON public.bot_post_starts
            AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END;
$$;

COMMIT;
