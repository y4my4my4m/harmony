-- Bots and webhooks open forum posts.
--
-- bot_create_thread gains p_applied_tags. In a forum a thread opens without a parent message
--   and with the forum's tags: a bridged thread (p_discord_thread_id) takes those its platform
--   applied, at most 5; another bot's thread takes unmoderated tags and meets require_tag, as
--   forum_post_tags_checked decides for a caller without MANAGE_THREADS.
-- execute_channel_webhook gains Discord's thread_id query parameter and thread_name and
--   applied_tags fields (p_thread_id, p_thread_name, p_applied_tags):
--     forum         p_thread_name opens a post whose first message is the webhook's, with
--                   p_applied_tags as for a bot; p_thread_id posts in one of its posts; one of
--                   the two, never both.
--     text channel  p_thread_id posts in one of its threads; p_thread_name is refused.
--   A locked thread refuses the webhook. AutoMod refusing a post's first message refuses the
--   post. The result adds thread_id. The post's notice names the webhook as actor_name.
-- assert_webhook_channel takes forums.
-- list_forum_posts adds the starter's bot {id, display_name, avatar_url} as get_bot_authors
--   shows it to the caller, and two columns: auto_archived and last_read_at.
--     Open posts (p_archived false): every post no person closed, so also one the idle sweep
--     closed (threads.auto_archived), in sort order; the pinned post first on the first page,
--     whatever its state. Closed posts (p_archived true): archived by a person, not pinned.
--     'activity' sorts by the later of the last message and the post's creation.
--     last_read_at: the caller's thread_read_state marker, else when the caller joined the server;
--     no earlier than the post's last message when the caller wrote it.
--     The page is cut before the starter and reactions are read: one index range per page
--     (idx_threads_forum_*), then one starter and one reaction read per listed post, and one
--     get_bot_authors call for the page. A search reads its candidates from forum_post_search
--     and matches them again in sort order until the page is full; a tag filter walks the index
--     until the page is full.
--     A stub (federation_status 'stub': a post a federated message opened before its ChatThread)
--     is not listed: it has no creator, title or tags of its own until it settles.
-- forum_post_search: a forum post's title and starter text as a search matches them, with
--   trigram indexes.
-- threads.auto_archived: the idle sweep closed the thread (20261212100003 keeps it).
-- thread_read_state: when an account last read a thread. mark_thread_as_read(thread) writes the
--   caller's row and sends {type: 'thread:read', thread_id, channel_id, last_read_at} to the
--   caller's sessions (user_event on user:<profile id>).
-- refuse_forum_top_level_message refuses every non-system message outside a post, whoever
--   inserts it.
--
-- Error messages added, each beginning with its code:
--   WEBHOOK_FORUM_THREAD_REQUIRED   22023  a forum without thread_name or thread_id (Discord 220001)
--   WEBHOOK_FORUM_THREAD_CONFLICT   22023  both (Discord 220002)
--   WEBHOOK_THREAD_NAME_FORUM_ONLY  22023  thread_name outside a forum (Discord 220003)
--   WEBHOOK_UNKNOWN_THREAD          P0002  thread_id names no thread of the channel (Discord 10003)
--   WEBHOOK_THREAD_LOCKED           42501  the thread is locked (Discord 160005)
--   WEBHOOK_INVALID_THREAD_NAME     22023  thread_name not 1 to 100 characters
--   FORUM_TAG_LIMIT, FORUM_TAG_UNKNOWN, FORUM_TAG_MODERATED, FORUM_TAG_REQUIRED as
--   forum_post_tags_checked.
--
-- Converges by state.

BEGIN;

SET LOCAL lock_timeout = '3s';

-- The locks the DDL below takes on hot tables, taken first, in the order a message insert takes
-- them: an insert waits on messages holding none of the others. threads: ALTER TABLE; messages
-- and channels: triggers.
LOCK TABLE public.messages IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.threads IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public.channels IN SHARE ROW EXCLUSIVE MODE;

-- ---------------------------------------------------------------------------
-- Messages outside a post
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.refuse_forum_top_level_message()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.thread_id IS NULL AND NEW.channel_id IS NOT NULL AND NEW.is_system IS NOT TRUE
       AND EXISTS (SELECT 1 FROM public.channels c WHERE c.id = NEW.channel_id AND c.type = 15) THEN
        RAISE EXCEPTION 'a forum takes messages in its posts' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.refuse_forum_top_level_message() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Bots
-- ---------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.bot_create_thread(uuid, uuid, text, uuid, text, jsonb, timestamptz, text);

-- As 20261123300004_bridge_thread_titles.sql, with forum posts.
CREATE OR REPLACE FUNCTION public.bot_create_thread(
    p_bot_id uuid,
    p_channel_id uuid,
    p_name text,
    p_parent_message_id uuid DEFAULT NULL,
    p_discord_thread_id text DEFAULT NULL,
    p_discord_user jsonb DEFAULT NULL,
    p_created_at timestamptz DEFAULT NULL,
    p_starter_discord_user_id text DEFAULT NULL,
    p_applied_tags uuid[] DEFAULT NULL)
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
    v_starter_author text;
    v_starter_at timestamptz;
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
    IF v_opted OR public.bridge_privacy_hides(v_server_id, 'discord', v_starter_author, v_starter_at) THEN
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
            VALUES (p_channel_id, p_parent_message_id, v_name, NULL, 1440)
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
        v_thread_id := gen_random_uuid();
        INSERT INTO public.messages (channel_id, content, is_system, metadata)
        VALUES (p_channel_id,
                '[{"type": "text", "text": "started a thread"}]'::jsonb, true,
                v_notice || jsonb_build_object('thread_id', v_thread_id, 'standalone', true))
        RETURNING id INTO v_notice_id;

        PERFORM set_config('harmony.forum_post_open', 'on', true);
        INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by, auto_archive_duration, applied_tags)
        VALUES (v_thread_id, p_channel_id, v_notice_id, v_name, NULL, 1440, v_tags);
        PERFORM set_config('harmony.forum_post_open', '', true);
    END IF;

    IF v_bridge_id IS NOT NULL THEN
        INSERT INTO public.discord_bridge_threads (thread_id, bridge_id, discord_thread_id)
        VALUES (v_thread_id, v_bridge_id, p_discord_thread_id)
        ON CONFLICT (thread_id) DO NOTHING;
    END IF;

    RETURN v_thread_id;
END;
$$;
COMMENT ON FUNCTION public.bot_create_thread(uuid, uuid, text, uuid, text, jsonb, timestamptz, text, uuid[]) IS
    'Create a thread as a bot (bot gateway, service role); permissions are checked by the gateway.';

REVOKE ALL ON FUNCTION public.bot_create_thread(uuid, uuid, text, uuid, text, jsonb, timestamptz, text, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bot_create_thread(uuid, uuid, text, uuid, text, jsonb, timestamptz, text, uuid[]) TO service_role;

-- 20261203200001 replaces this signature with one more argument; on its schema this file adds
-- no second one.
DO $$
BEGIN
    IF to_regprocedure('public.bot_create_thread(uuid, uuid, text, uuid, text, jsonb, timestamptz, text, uuid[], integer)') IS NOT NULL THEN
        DROP FUNCTION public.bot_create_thread(uuid, uuid, text, uuid, text, jsonb, timestamptz, text, uuid[]);
    END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Webhooks
-- ---------------------------------------------------------------------------

-- As 20261028600001_outgoing_webhooks.sql, with forums.
CREATE OR REPLACE FUNCTION public.assert_webhook_channel(p_channel_id uuid)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    v_channel record;
BEGIN
    IF NOT (public.webhook_settings() ->> 'incoming_enabled')::boolean THEN
        RAISE EXCEPTION 'WEBHOOK_DISABLED: webhooks are turned off on this instance'
            USING ERRCODE = '42501';
    END IF;
    SELECT c.server_id, c.type, c.is_remote, s.is_local_server INTO v_channel
      FROM public.channels c
      JOIN public.servers s ON s.id = c.server_id
     WHERE c.id = p_channel_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Channel not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_channel.is_remote IS TRUE OR v_channel.is_local_server IS FALSE
       OR COALESCE(v_channel.type, 0) NOT IN (0, 15) THEN
        RAISE EXCEPTION 'WEBHOOK_CHANNEL_UNSUPPORTED: webhooks post to text and forum channels of this instance''s servers'
            USING ERRCODE = '22023';
    END IF;
    IF public.channel_messages_encrypted(p_channel_id) THEN
        RAISE EXCEPTION 'WEBHOOK_CHANNEL_ENCRYPTED: this channel is end-to-end encrypted'
            USING ERRCODE = '42501';
    END IF;
    RETURN v_channel.server_id;
END;
$$;
REVOKE ALL ON FUNCTION public.assert_webhook_channel(uuid) FROM PUBLIC, anon, authenticated;

DROP FUNCTION IF EXISTS public.execute_channel_webhook(uuid, text, text, text, text, boolean);

-- As 20261010800001_channel_webhooks.sql, with threads and forum posts. p_token_hash: SHA-256
-- hex of the URL token. p_username and p_avatar_url override the webhook's name and avatar for
-- this message; blank keeps them. Returns {id, channel_id, thread_id, created_at, name,
-- avatar_url, content}, or NULL when AutoMod drops the message. AutoMod judges a new post's
-- first message with its title. A new post goes with its dropped first message: the function
-- body is rolled back (SQLSTATE HF001 is its own) and AutoMod's record made again
-- (forum_post_blocked).
CREATE OR REPLACE FUNCTION public.execute_channel_webhook(
    p_webhook_id uuid,
    p_token_hash text,
    p_content text,
    p_username text DEFAULT NULL,
    p_avatar_url text DEFAULT NULL,
    p_suppress_embeds boolean DEFAULT false,
    p_thread_id uuid DEFAULT NULL,
    p_thread_name text DEFAULT NULL,
    p_applied_tags uuid[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_hook public.channel_webhooks;
    v_server_id uuid;
    v_forum boolean;
    v_thread public.threads%ROWTYPE;
    v_thread_id uuid;
    v_title text := NULLIF(btrim(p_thread_name), '');
    v_tags uuid[];
    v_notice_id uuid;
    v_name text;
    v_avatar text;
    v_parts jsonb;
    v_metadata jsonb;
    v_id uuid;
    v_created timestamptz;
    v_noted text;
BEGIN
    SELECT * INTO v_hook FROM public.channel_webhooks WHERE id = p_webhook_id;
    IF NOT FOUND OR NOT v_hook.is_active OR p_token_hash IS NULL
       OR v_hook.token_hash IS DISTINCT FROM lower(p_token_hash) THEN
        RAISE EXCEPTION 'WEBHOOK_UNAUTHORIZED: invalid webhook token' USING ERRCODE = '28000';
    END IF;

    -- A webhook posts as its creator's integration: it stops with a deactivated backing bot
    -- or a suspended or deleted creator.
    IF NOT EXISTS (SELECT 1 FROM public.bots b WHERE b.id = v_hook.bot_id AND b.is_active)
       OR EXISTS (SELECT 1 FROM public.profiles p
                   WHERE p.id = v_hook.created_by AND (p.is_suspended OR p.deleted_at IS NOT NULL)) THEN
        RAISE EXCEPTION 'WEBHOOK_UNAUTHORIZED: invalid webhook token' USING ERRCODE = '28000';
    END IF;

    v_server_id := public.assert_webhook_channel(v_hook.channel_id);
    SELECT c.type = 15 INTO v_forum FROM public.channels c WHERE c.id = v_hook.channel_id;

    IF v_forum AND p_thread_id IS NULL AND p_thread_name IS NULL THEN
        RAISE EXCEPTION 'WEBHOOK_FORUM_THREAD_REQUIRED: a forum takes a thread_name or a thread_id'
            USING ERRCODE = '22023';
    END IF;
    IF v_forum AND p_thread_id IS NOT NULL AND p_thread_name IS NOT NULL THEN
        RAISE EXCEPTION 'WEBHOOK_FORUM_THREAD_CONFLICT: a forum takes a thread_name or a thread_id, not both'
            USING ERRCODE = '22023';
    END IF;
    IF NOT v_forum AND p_thread_name IS NOT NULL THEN
        RAISE EXCEPTION 'WEBHOOK_THREAD_NAME_FORUM_ONLY: webhooks open threads in forum channels only'
            USING ERRCODE = '22023';
    END IF;
    IF p_thread_id IS NOT NULL THEN
        SELECT * INTO v_thread FROM public.threads t
         WHERE t.id = p_thread_id AND t.channel_id = v_hook.channel_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'WEBHOOK_UNKNOWN_THREAD: no such thread in this channel' USING ERRCODE = 'P0002';
        END IF;
        IF v_thread.locked IS TRUE THEN
            RAISE EXCEPTION 'WEBHOOK_THREAD_LOCKED: the thread is locked' USING ERRCODE = '42501';
        END IF;
        v_thread_id := v_thread.id;
    END IF;
    IF p_thread_name IS NOT NULL AND char_length(COALESCE(v_title, '')) NOT BETWEEN 1 AND 100 THEN
        RAISE EXCEPTION 'WEBHOOK_INVALID_THREAD_NAME: thread_name must be 1 to 100 characters'
            USING ERRCODE = '22023';
    END IF;

    v_name := CASE WHEN NULLIF(btrim(p_username), '') IS NULL THEN v_hook.name
                   ELSE public.webhook_normalize_name(p_username) END;
    v_avatar := COALESCE(public.webhook_normalize_avatar_url(p_avatar_url), v_hook.avatar_url);

    IF p_content IS NULL OR p_content !~ '[^[:space:]]' THEN
        RAISE EXCEPTION 'WEBHOOK_EMPTY_MESSAGE: a webhook message needs text' USING ERRCODE = '22023';
    END IF;
    IF char_length(p_content) > 50000 THEN
        RAISE EXCEPTION 'WEBHOOK_CONTENT_TOO_LONG: text exceeds 50000 characters' USING ERRCODE = '22001';
    END IF;
    v_parts := public.webhook_message_parts(p_content);
    IF public.jsonb_text_content_length(v_parts)
       > public.get_instance_config_int('max_message_length', 2000, 50000) THEN
        RAISE EXCEPTION 'WEBHOOK_CONTENT_TOO_LONG: text exceeds the instance limit of % characters',
            public.get_instance_config_int('max_message_length', 2000, 50000)
            USING ERRCODE = '22001';
    END IF;

    v_metadata := jsonb_build_object(
        'bot', true,
        'created_via', 'webhook',
        'webhook', jsonb_build_object('id', v_hook.id, 'name', v_name, 'avatar_url', v_avatar));
    IF p_suppress_embeds IS TRUE THEN
        v_metadata := v_metadata || jsonb_build_object('suppress_embeds', true);
    END IF;

    IF v_title IS NOT NULL THEN
        v_tags := public.forum_post_tags_checked(v_hook.channel_id, NULL, v_server_id, p_applied_tags, '{}');
        v_thread_id := gen_random_uuid();
        INSERT INTO public.messages (channel_id, content, is_system, metadata)
        VALUES (v_hook.channel_id,
                '[{"type": "text", "text": "started a thread"}]'::jsonb, true,
                jsonb_build_object('type', 'thread_created', 'actor_name', v_name, 'thread_id', v_thread_id,
                                   'thread_name', v_title, 'standalone', true))
        RETURNING id INTO v_notice_id;

        PERFORM set_config('harmony.forum_post_open', 'on', true);
        INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by, applied_tags)
        VALUES (v_thread_id, v_hook.channel_id, v_notice_id, v_title, NULL, v_tags);
        PERFORM set_config('harmony.forum_post_open', '', true);
        PERFORM set_config('harmony.automod_noted', '[]', true);
    END IF;

    IF v_title IS NOT NULL THEN
        PERFORM set_config('harmony.forum_starter', v_thread_id::text, true);
    END IF;
    INSERT INTO public.messages (channel_id, thread_id, bot_id, content, metadata)
    VALUES (v_hook.channel_id, v_thread_id, v_hook.bot_id, v_parts, v_metadata)
    RETURNING id, created_at INTO v_id, v_created;
    PERFORM set_config('harmony.forum_starter', '', true);

    IF v_id IS NULL THEN
        IF v_title IS NULL THEN
            RETURN NULL;
        END IF;
        -- The post goes with its refused first message.
        v_noted := current_setting('harmony.automod_noted', true);
        RAISE EXCEPTION 'forum post blocked' USING ERRCODE = 'HF001';
    END IF;
    PERFORM set_config('harmony.automod_noted', '', true);

    UPDATE public.channel_webhooks
       SET last_used_at = now(), use_count = use_count + 1
     WHERE id = v_hook.id;

    RETURN jsonb_build_object('id', v_id, 'channel_id', v_hook.channel_id, 'thread_id', v_thread_id,
                              'created_at', v_created, 'name', v_name, 'avatar_url', v_avatar,
                              'content', v_parts);
EXCEPTION WHEN SQLSTATE 'HF001' THEN
    PERFORM set_config('harmony.automod_noted', '[]', true);
    PERFORM public.forum_post_blocked(v_noted::jsonb);
    RETURN NULL;
END;
$$;

COMMENT ON FUNCTION public.execute_channel_webhook(uuid, text, text, text, text, boolean, uuid, text, uuid[]) IS
    'Post a webhook message; service_role only (federation backend).';

REVOKE ALL ON FUNCTION public.execute_channel_webhook(uuid, text, text, text, text, boolean, uuid, text, uuid[])
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.execute_channel_webhook(uuid, text, text, text, text, boolean, uuid, text, uuid[])
    TO service_role;

-- ---------------------------------------------------------------------------
-- Read markers
-- ---------------------------------------------------------------------------

ALTER TABLE public.threads ADD COLUMN IF NOT EXISTS auto_archived boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.threads.auto_archived IS
    'The idle sweep (auto_archive_threads) closed the thread. False on an open thread, a locked one, and one a person closed.';

-- The key is a column of its own: a primary key over both foreign keys makes the table a
-- PostgREST junction, and threads?select=...,profiles(...) then fails with PGRST201.
CREATE TABLE IF NOT EXISTS public.thread_read_state (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    thread_id uuid NOT NULL REFERENCES public.threads(id) ON DELETE CASCADE,
    last_read_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT thread_read_state_user_thread_key UNIQUE (user_id, thread_id)
);

CREATE INDEX IF NOT EXISTS idx_thread_read_state_thread ON public.thread_read_state(thread_id);

COMMENT ON TABLE public.thread_read_state IS
    'When an account last read a thread. Written by mark_thread_as_read; a thread is unread while its last message is later.';

ALTER TABLE public.thread_read_state ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.thread_read_state FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.thread_read_state TO authenticated;
GRANT ALL ON TABLE public.thread_read_state TO service_role;

-- The marker is no earlier than the thread's last message: a message stamped ahead of this
-- clock (a remote instance's) is read too. Returns the marker; NULL for a thread the caller
-- cannot view.
CREATE OR REPLACE FUNCTION public.mark_thread_as_read(p_thread_id uuid)
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_me uuid := public.get_current_profile_id();
    v_channel uuid;
    v_last timestamptz;
    v_at timestamptz;
BEGIN
    IF v_me IS NULL THEN
        RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
    END IF;

    SELECT t.channel_id, t.last_message_at INTO v_channel, v_last
      FROM public.threads t WHERE t.id = p_thread_id;
    IF v_channel IS NULL OR NOT public.can_view_channel(v_me, v_channel) THEN
        RETURN NULL;
    END IF;

    INSERT INTO public.thread_read_state AS r (user_id, thread_id, last_read_at)
    VALUES (v_me, p_thread_id, GREATEST(now(), v_last))
    ON CONFLICT (user_id, thread_id) DO UPDATE SET last_read_at = EXCLUDED.last_read_at
    RETURNING r.last_read_at INTO v_at;

    BEGIN
        PERFORM realtime.send(
            jsonb_build_object('type', 'thread:read', 'thread_id', p_thread_id, 'channel_id', v_channel,
                               'last_read_at', v_at),
            'user_event', 'user:' || v_me::text, true);
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'mark_thread_as_read broadcast failed: %', SQLERRM;
    END;

    RETURN v_at;
END;
$$;

REVOKE ALL ON FUNCTION public.mark_thread_as_read(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_thread_as_read(uuid) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- The list
-- ---------------------------------------------------------------------------

-- One per set and sort of list_forum_posts; each predicate is the list's own. A reply moves
-- last_message_at, so it writes a threads row that is not heap-only.
-- GREATEST, and CASE in the list's bounds, not COALESCE: under RLS the planner takes a
-- CoalesceExpr for leaky (contain_leaked_vars) and keeps a leaky clause out of the index
-- condition, so the page's bound would filter every earlier row.
CREATE INDEX IF NOT EXISTS idx_threads_forum_open_activity
    ON public.threads (channel_id, (GREATEST(last_message_at, created_at)), id)
    WHERE (archived IS NOT TRUE OR auto_archived);
CREATE INDEX IF NOT EXISTS idx_threads_forum_open_created
    ON public.threads (channel_id, created_at, id)
    WHERE (archived IS NOT TRUE OR auto_archived);
CREATE INDEX IF NOT EXISTS idx_threads_forum_closed_activity
    ON public.threads (channel_id, (GREATEST(last_message_at, created_at)), id)
    WHERE (archived AND NOT auto_archived);
CREATE INDEX IF NOT EXISTS idx_threads_forum_closed_created
    ON public.threads (channel_id, created_at, id)
    WHERE (archived AND NOT auto_archived);

-- One row per thread of a forum. name_key: lower(name). The starter is the post's first message
-- that is not the server's own, by (created_at, id), as list_forum_posts reads it; starter_key is
-- lower() of its text parts as jsonb_path_query_array(content, '$[*] ? (@.type == "text").text')
-- renders them, NULL while the post holds no message or its starter is encrypted. Written by
-- triggers: a thread's insert, rename or move (forum_post_search_title), a message's insert,
-- change or delete (forum_post_search_starter), a channel that becomes a forum
-- (forum_post_search_forum). A table of its own: a reply rewrites its thread's row
-- (last_message_at, not heap-only), which would insert every trigram of an index on threads
-- again.
CREATE TABLE IF NOT EXISTS public.forum_post_search (
    thread_id uuid PRIMARY KEY REFERENCES public.threads(id) ON DELETE CASCADE,
    channel_id uuid NOT NULL,
    name_key text NOT NULL,
    starter_id uuid,
    starter_at timestamptz,
    starter_key text
);

CREATE INDEX IF NOT EXISTS idx_forum_post_search_channel ON public.forum_post_search(channel_id);
CREATE INDEX IF NOT EXISTS idx_forum_post_search_name
    ON public.forum_post_search USING gin (name_key extensions.gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_forum_post_search_starter
    ON public.forum_post_search USING gin (starter_key extensions.gin_trgm_ops) WHERE starter_key IS NOT NULL;

COMMENT ON TABLE public.forum_post_search IS
    'A forum post''s title and starter text, lower-cased, as list_forum_posts searches them. Written by triggers only.';

ALTER TABLE public.forum_post_search ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.forum_post_search FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.forum_post_search TO service_role;

-- Rows for the threads of p_channel_id's forum that have none, every forum's when NULL.
CREATE OR REPLACE FUNCTION harmony_private.forum_post_search_fill(p_channel_id uuid)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    INSERT INTO public.forum_post_search (thread_id, channel_id, name_key, starter_id, starter_at, starter_key)
    SELECT t.id, t.channel_id, lower(t.name), s.id, s.created_at,
           CASE WHEN s.encrypted IS NOT TRUE
                THEN lower(jsonb_path_query_array(s.content, '$[*] ? (@.type == "text").text')::text) END
      FROM public.threads t
      JOIN public.channels c ON c.id = t.channel_id AND c.type = 15
      LEFT JOIN LATERAL (
          SELECT m.id, m.created_at, m.content, m.encrypted FROM public.messages m
           WHERE m.thread_id = t.id AND m.is_system IS NOT TRUE
           ORDER BY m.created_at, m.id
           LIMIT 1) s ON true
     WHERE p_channel_id IS NULL OR t.channel_id = p_channel_id
    ON CONFLICT (thread_id) DO NOTHING
$$;

-- The starter of p_thread_id read again. A deleted thread's row is left to go with it: a
-- delete_thread_messages delete runs before the cascade, and forum_post_search_thread_id_fkey
-- checks an update of a row this transaction inserted.
CREATE OR REPLACE FUNCTION harmony_private.forum_post_search_restart(p_thread_id uuid)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    UPDATE public.forum_post_search f
       SET (starter_id, starter_at, starter_key) = (
           SELECT m.id, m.created_at,
                  CASE WHEN m.encrypted IS NOT TRUE
                       THEN lower(jsonb_path_query_array(m.content, '$[*] ? (@.type == "text").text')::text) END
             FROM public.messages m
            WHERE m.thread_id = f.thread_id AND m.is_system IS NOT TRUE
            ORDER BY m.created_at, m.id
            LIMIT 1)
     WHERE f.thread_id = p_thread_id
       AND EXISTS (SELECT 1 FROM public.threads t WHERE t.id = p_thread_id)
$$;

REVOKE ALL ON FUNCTION harmony_private.forum_post_search_fill(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION harmony_private.forum_post_search_restart(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.forum_post_search_title()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.channels c WHERE c.id = NEW.channel_id AND c.type = 15) THEN
        IF TG_OP = 'UPDATE' THEN
            DELETE FROM public.forum_post_search WHERE thread_id = NEW.id;
        END IF;
        RETURN NULL;
    END IF;
    INSERT INTO public.forum_post_search (thread_id, channel_id, name_key)
    VALUES (NEW.id, NEW.channel_id, lower(NEW.name))
    ON CONFLICT (thread_id) DO UPDATE SET channel_id = EXCLUDED.channel_id, name_key = EXCLUDED.name_key;
    PERFORM harmony_private.forum_post_search_restart(NEW.id);
    RETURN NULL;
END;
$$;

-- A message sorting before the held starter becomes it; a change to the held starter, or its
-- delete, reads the starter again. A reply costs one primary key read of forum_post_search.
CREATE OR REPLACE FUNCTION public.forum_post_search_starter()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF TG_OP <> 'INSERT' AND OLD.thread_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM public.forum_post_search f
                    WHERE f.thread_id = OLD.thread_id AND f.starter_id = OLD.id) THEN
        PERFORM harmony_private.forum_post_search_restart(OLD.thread_id);
    END IF;
    IF TG_OP <> 'DELETE' AND NEW.thread_id IS NOT NULL AND NEW.is_system IS NOT TRUE THEN
        UPDATE public.forum_post_search f
           SET starter_id = NEW.id,
               starter_at = NEW.created_at,
               starter_key = CASE WHEN NEW.encrypted IS NOT TRUE
                                  THEN lower(jsonb_path_query_array(NEW.content, '$[*] ? (@.type == "text").text')::text) END
         WHERE f.thread_id = NEW.thread_id
           AND (f.starter_id IS NULL OR (NEW.created_at, NEW.id) < (f.starter_at, f.starter_id));
    END IF;
    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.forum_post_search_forum()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    PERFORM harmony_private.forum_post_search_fill(NEW.id);
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.forum_post_search_title() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.forum_post_search_starter() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.forum_post_search_forum() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER z_threads_forum_post_search_insert
    AFTER INSERT ON public.threads
    FOR EACH ROW EXECUTE FUNCTION public.forum_post_search_title();
CREATE OR REPLACE TRIGGER z_threads_forum_post_search_update
    AFTER UPDATE OF name, channel_id ON public.threads
    FOR EACH ROW WHEN (OLD.name IS DISTINCT FROM NEW.name OR OLD.channel_id IS DISTINCT FROM NEW.channel_id)
    EXECUTE FUNCTION public.forum_post_search_title();

CREATE OR REPLACE TRIGGER z_messages_forum_post_search_insert
    AFTER INSERT ON public.messages
    FOR EACH ROW WHEN (NEW.thread_id IS NOT NULL AND NEW.is_system IS NOT TRUE)
    EXECUTE FUNCTION public.forum_post_search_starter();
CREATE OR REPLACE TRIGGER z_messages_forum_post_search_update
    AFTER UPDATE OF content, encrypted, is_system, thread_id, created_at ON public.messages
    FOR EACH ROW WHEN (OLD.thread_id IS NOT NULL OR NEW.thread_id IS NOT NULL)
    EXECUTE FUNCTION public.forum_post_search_starter();
CREATE OR REPLACE TRIGGER z_messages_forum_post_search_delete
    AFTER DELETE ON public.messages
    FOR EACH ROW WHEN (OLD.thread_id IS NOT NULL AND OLD.is_system IS NOT TRUE)
    EXECUTE FUNCTION public.forum_post_search_starter();

CREATE OR REPLACE TRIGGER z_channels_forum_post_search
    AFTER UPDATE OF type ON public.channels
    FOR EACH ROW WHEN (NEW.type = 15 AND OLD.type IS DISTINCT FROM 15)
    EXECUTE FUNCTION public.forum_post_search_forum();

SELECT harmony_private.forum_post_search_fill(NULL);

-- Ids of p_channel_id's posts whose title, or starter the caller reads, contains
-- lower(btrim(p_query)), from forum_post_search, past the policies of threads and messages:
-- list_forum_posts keeps the posts its caller reads and matches each again. A starter older than
-- the caller's history cutoff of the channel (current_user_history_cutoffs) is read only when
-- the caller wrote it, as messages_select_channel_member reads it. A query of 3 characters or
-- more reads the trigram indexes; a shorter one, from which pg_trgm extracts no trigram, the
-- forum's rows.
CREATE OR REPLACE FUNCTION harmony_private.forum_post_matches(p_channel_id uuid, p_query text)
RETURNS SETOF uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_needle text := lower(btrim(p_query));
    v_pattern text;
    v_cutoff timestamptz;
    v_me uuid;
BEGIN
    IF COALESCE(v_needle, '') = '' THEN
        RETURN;
    END IF;
    v_cutoff := (public.current_user_history_cutoffs() ->> p_channel_id::text)::timestamptz;
    IF v_cutoff IS NOT NULL THEN
        v_me := public.get_current_profile_id();
    END IF;
    IF char_length(v_needle) < 3 THEN
        RETURN QUERY
            SELECT f.thread_id FROM public.forum_post_search f
             WHERE f.channel_id = p_channel_id
               AND (strpos(f.name_key, v_needle) > 0
                    OR (strpos(f.starter_key, v_needle) > 0
                        AND (v_cutoff IS NULL OR f.starter_at >= v_cutoff
                             OR EXISTS (SELECT 1 FROM public.messages m
                                         WHERE m.id = f.starter_id AND m.user_id = v_me))));
        RETURN;
    END IF;
    -- LIKE's escape character is the backslash.
    v_pattern := '%' || replace(replace(replace(v_needle, '\', '\\'), '%', '\%'), '_', '\_') || '%';
    RETURN QUERY
        SELECT f.thread_id FROM public.forum_post_search f
         WHERE (f.name_key LIKE v_pattern
                OR (f.starter_key LIKE v_pattern
                    AND (v_cutoff IS NULL OR f.starter_at >= v_cutoff
                         OR EXISTS (SELECT 1 FROM public.messages m
                                     WHERE m.id = f.starter_id AND m.user_id = v_me))))
           AND f.channel_id = p_channel_id;
END;
$$;

REVOKE ALL ON FUNCTION harmony_private.forum_post_matches(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harmony_private.forum_post_matches(uuid, text) TO authenticated, service_role;

-- The return type changes; CREATE OR REPLACE cannot add an output column.
DROP FUNCTION IF EXISTS public.list_forum_posts(uuid, text, uuid[], text, boolean, integer, timestamptz, uuid);

-- As 20261203100001_forum_channels.sql, with the starter's bot, auto_archived and last_read_at.
-- The page is one of five arms, chosen by the arguments alone (a one-time filter each): open or
-- closed posts by activity or creation, each an ordered range of its index, or the search. The
-- pinned post is a sixth, on the first page of open posts. Without p_sort the forum's default
-- sort applies (forum_settings.default_sort, else activity).
-- The search's candidates are forum_post_matches'; each is matched against the title and the
-- starter as the caller reads them, in sort order, until the page is full (OFFSET 0 keeps the
-- match above the sort). Where the caller's history cutoff hides a post's starter, the post
-- matches by its title alone.
-- 30,000 posts, one starter each, as a member, supabase/postgres 15.8.1.060: a search of 3 or
-- more characters 10 to 40 ms; a search reading every post, as the arm did without
-- forum_post_search, 85 to 90 ms unless the page filled early (26 to 35 ms). A one-letter query
-- holds every post as a candidate: 40 to 85 ms.
-- The body calls get_bot_authors, which 20261204100001_bot_authors.sql creates: with
-- check_function_bodies off it is checked at the first call, not here.
SET LOCAL check_function_bodies = off;
CREATE FUNCTION public.list_forum_posts(
    p_channel_id uuid,
    p_sort text DEFAULT NULL,
    p_tag_ids uuid[] DEFAULT NULL,
    p_query text DEFAULT NULL,
    p_archived boolean DEFAULT false,
    p_limit integer DEFAULT 30,
    p_before_at timestamptz DEFAULT NULL,
    p_before_id uuid DEFAULT NULL)
RETURNS TABLE (
    id uuid,
    channel_id uuid,
    name text,
    created_by uuid,
    created_at timestamptz,
    archived boolean,
    locked boolean,
    pinned boolean,
    applied_tags uuid[],
    message_count integer,
    member_count integer,
    last_message_at timestamptz,
    sort_at timestamptz,
    is_member boolean,
    starter jsonb,
    reaction_count integer,
    reacted boolean,
    auto_archived boolean,
    last_read_at timestamptz)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
    WITH me AS (SELECT public.get_current_profile_id() AS id),
    fs AS (SELECT s.default_reaction_emoji, s.default_reaction_emoji_id, s.default_sort
             FROM public.forum_settings s WHERE s.channel_id = p_channel_id),
    sorted AS (SELECT COALESCE(p_sort, (SELECT fs.default_sort FROM fs), 'activity') AS sort),
    joined AS (SELECT us.created_at AS at
                 FROM public.channels c
                 JOIN public.user_servers us ON us.server_id = c.server_id
                WHERE c.id = p_channel_id AND us.user_id = (SELECT me.id FROM me) AND us.status = 'accepted'),
    page AS (
        (SELECT t.*, GREATEST(t.last_message_at, t.created_at) AS sort_key
           FROM public.threads t
          WHERE p_archived IS NOT TRUE AND (SELECT sorted.sort FROM sorted) IS DISTINCT FROM 'creation'
            AND NULLIF(btrim(COALESCE(p_query, '')), '') IS NULL
            AND t.channel_id = p_channel_id
            AND (t.archived IS NOT TRUE OR t.auto_archived)
            AND NOT t.pinned
            AND (p_tag_ids IS NULL OR cardinality(p_tag_ids) = 0 OR t.applied_tags && p_tag_ids)
            AND t.federation_status IS DISTINCT FROM 'stub'
            AND (GREATEST(t.last_message_at, t.created_at), t.id)
                < (CASE WHEN p_before_at IS NULL THEN 'infinity'::timestamptz ELSE p_before_at END,
                   CASE WHEN p_before_id IS NULL THEN 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid ELSE p_before_id END)
          ORDER BY GREATEST(t.last_message_at, t.created_at) DESC, t.id DESC
          LIMIT LEAST(GREATEST(COALESCE(p_limit, 30), 1), 100))
        UNION ALL
        (SELECT t.*, t.created_at AS sort_key
           FROM public.threads t
          WHERE p_archived IS NOT TRUE AND (SELECT sorted.sort FROM sorted) = 'creation'
            AND NULLIF(btrim(COALESCE(p_query, '')), '') IS NULL
            AND t.channel_id = p_channel_id
            AND (t.archived IS NOT TRUE OR t.auto_archived)
            AND NOT t.pinned
            AND (p_tag_ids IS NULL OR cardinality(p_tag_ids) = 0 OR t.applied_tags && p_tag_ids)
            AND t.federation_status IS DISTINCT FROM 'stub'
            AND (t.created_at, t.id)
                < (CASE WHEN p_before_at IS NULL THEN 'infinity'::timestamptz ELSE p_before_at END,
                   CASE WHEN p_before_id IS NULL THEN 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid ELSE p_before_id END)
          ORDER BY t.created_at DESC, t.id DESC
          LIMIT LEAST(GREATEST(COALESCE(p_limit, 30), 1), 100))
        UNION ALL
        (SELECT t.*, GREATEST(t.last_message_at, t.created_at) AS sort_key
           FROM public.threads t
          WHERE p_archived IS TRUE AND (SELECT sorted.sort FROM sorted) IS DISTINCT FROM 'creation'
            AND NULLIF(btrim(COALESCE(p_query, '')), '') IS NULL
            AND t.channel_id = p_channel_id
            AND (t.archived AND NOT t.auto_archived)
            AND NOT t.pinned
            AND (p_tag_ids IS NULL OR cardinality(p_tag_ids) = 0 OR t.applied_tags && p_tag_ids)
            AND t.federation_status IS DISTINCT FROM 'stub'
            AND (GREATEST(t.last_message_at, t.created_at), t.id)
                < (CASE WHEN p_before_at IS NULL THEN 'infinity'::timestamptz ELSE p_before_at END,
                   CASE WHEN p_before_id IS NULL THEN 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid ELSE p_before_id END)
          ORDER BY GREATEST(t.last_message_at, t.created_at) DESC, t.id DESC
          LIMIT LEAST(GREATEST(COALESCE(p_limit, 30), 1), 100))
        UNION ALL
        (SELECT t.*, t.created_at AS sort_key
           FROM public.threads t
          WHERE p_archived IS TRUE AND (SELECT sorted.sort FROM sorted) = 'creation'
            AND NULLIF(btrim(COALESCE(p_query, '')), '') IS NULL
            AND t.channel_id = p_channel_id
            AND (t.archived AND NOT t.auto_archived)
            AND NOT t.pinned
            AND (p_tag_ids IS NULL OR cardinality(p_tag_ids) = 0 OR t.applied_tags && p_tag_ids)
            AND t.federation_status IS DISTINCT FROM 'stub'
            AND (t.created_at, t.id)
                < (CASE WHEN p_before_at IS NULL THEN 'infinity'::timestamptz ELSE p_before_at END,
                   CASE WHEN p_before_id IS NULL THEN 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid ELSE p_before_id END)
          ORDER BY t.created_at DESC, t.id DESC
          LIMIT LEAST(GREATEST(COALESCE(p_limit, 30), 1), 100))
        UNION ALL
        -- Search: the title, and the starter's text when it is not encrypted.
        (SELECT x.*
           FROM (SELECT t.*,
                        CASE WHEN (SELECT sorted.sort FROM sorted) = 'creation' THEN t.created_at
                             ELSE GREATEST(t.last_message_at, t.created_at) END AS sort_key
                   FROM public.threads t
                  WHERE NULLIF(btrim(COALESCE(p_query, '')), '') IS NOT NULL
                    AND t.id IN (SELECT harmony_private.forum_post_matches(p_channel_id, p_query))
                    AND t.channel_id = p_channel_id
                    AND CASE WHEN p_archived IS TRUE THEN t.archived AND NOT t.auto_archived
                             ELSE t.archived IS NOT TRUE OR t.auto_archived END
                    AND NOT t.pinned
                    AND (p_tag_ids IS NULL OR cardinality(p_tag_ids) = 0 OR t.applied_tags && p_tag_ids)
                    AND t.federation_status IS DISTINCT FROM 'stub'
                  ORDER BY sort_key DESC, t.id DESC
                 OFFSET 0) x
          WHERE (x.sort_key, x.id)
                < (CASE WHEN p_before_at IS NULL THEN 'infinity'::timestamptz ELSE p_before_at END,
                   CASE WHEN p_before_id IS NULL THEN 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid ELSE p_before_id END)
            AND (strpos(lower(x.name), lower(btrim(p_query))) > 0
                 OR (SELECT strpos(lower(jsonb_path_query_array(s.content, '$[*] ? (@.type == "text").text')::text),
                                   lower(btrim(p_query))) > 0
                       FROM (SELECT m.content, m.encrypted FROM public.messages m
                              WHERE m.thread_id = x.id AND m.is_system IS NOT TRUE
                              ORDER BY m.created_at, m.id
                              LIMIT 1) s
                      WHERE s.encrypted IS NOT TRUE))
          LIMIT LEAST(GREATEST(COALESCE(p_limit, 30), 1), 100))
        UNION ALL
        (SELECT t.*,
                CASE WHEN (SELECT sorted.sort FROM sorted) = 'creation' THEN t.created_at
                     ELSE GREATEST(t.last_message_at, t.created_at) END AS sort_key
           FROM public.threads t
          WHERE p_archived IS NOT TRUE AND p_before_at IS NULL
            AND t.channel_id = p_channel_id
            AND t.pinned
            AND (p_tag_ids IS NULL OR cardinality(p_tag_ids) = 0 OR t.applied_tags && p_tag_ids)
            AND t.federation_status IS DISTINCT FROM 'stub'
            AND (NULLIF(btrim(COALESCE(p_query, '')), '') IS NULL
                 OR strpos(lower(t.name), lower(btrim(p_query))) > 0
                 OR (SELECT strpos(lower(jsonb_path_query_array(s.content, '$[*] ? (@.type == "text").text')::text),
                                   lower(btrim(p_query))) > 0
                       FROM (SELECT m.content, m.encrypted FROM public.messages m
                              WHERE m.thread_id = t.id AND m.is_system IS NOT TRUE
                              ORDER BY m.created_at, m.id
                              LIMIT 1) s
                      WHERE s.encrypted IS NOT TRUE)))
    ),
    listed AS MATERIALIZED (
        SELECT p.*, s.id AS s_id, s.user_id AS s_user_id, s.bot_id AS s_bot_id, s.content AS s_content,
               s.encrypted AS s_encrypted, s.encryption_metadata AS s_encryption_metadata,
               s.megolm_session_id AS s_megolm_session_id, s.megolm_message_index AS s_megolm_message_index,
               s.metadata AS s_metadata, s.is_deleted AS s_is_deleted, s.created_at AS s_created_at
          FROM page p
          LEFT JOIN LATERAL (
              SELECT m.* FROM public.messages m
               WHERE m.thread_id = p.id AND m.is_system IS NOT TRUE
               ORDER BY m.created_at, m.id
               LIMIT 1) s ON true),
    bots AS (
        SELECT b.id, b.display_name, b.avatar_url
          FROM public.get_bot_authors(ARRAY(SELECT DISTINCT l.s_bot_id FROM listed l WHERE l.s_bot_id IS NOT NULL)) b)
    SELECT p.id, p.channel_id, p.name, p.created_by, p.created_at, COALESCE(p.archived, false),
           COALESCE(p.locked, false), p.pinned, p.applied_tags, COALESCE(p.message_count, 0),
           COALESCE(p.member_count, 0), p.last_message_at, p.sort_key,
           EXISTS (SELECT 1 FROM public.thread_members tm, me
                    WHERE tm.thread_id = p.id AND tm.user_id = me.id),
           CASE WHEN p.s_id IS NULL THEN NULL ELSE jsonb_build_object(
               'id', p.s_id, 'user_id', p.s_user_id, 'bot_id', p.s_bot_id, 'content', p.s_content,
               'encrypted', p.s_encrypted, 'encryption_metadata', p.s_encryption_metadata,
               'megolm_session_id', p.s_megolm_session_id, 'megolm_message_index', p.s_megolm_message_index,
               'metadata', p.s_metadata, 'is_deleted', p.s_is_deleted, 'created_at', p.s_created_at,
               'bot', CASE WHEN p.s_bot_id IS NOT NULL THEN jsonb_build_object(
                          'id', b.id, 'display_name', b.display_name, 'avatar_url', b.avatar_url) END) END,
           COALESCE(r.n, 0)::integer,
           COALESCE(r.mine, false),
           p.auto_archived,
           GREATEST(COALESCE(rs.last_read_at, (SELECT joined.at FROM joined)),
                    CASE WHEN lm.user_id = (SELECT me.id FROM me) THEN p.last_message_at END)
      FROM listed p
      LEFT JOIN bots b ON b.id = p.s_bot_id
      LEFT JOIN LATERAL (
          SELECT count(*) AS n, bool_or(x.user_id = (SELECT me.id FROM me)) AS mine
            FROM public.reactions x, fs
           WHERE p.s_id IS NOT NULL AND x.message_id = p.s_id
             AND ((fs.default_reaction_emoji_id IS NOT NULL AND x.emoji_id = fs.default_reaction_emoji_id)
                  OR (fs.default_reaction_emoji IS NOT NULL AND x.emoji_id IS NULL
                      AND x.custom_emoji_content = fs.default_reaction_emoji))) r ON true
      LEFT JOIN public.thread_read_state rs
             ON rs.thread_id = p.id AND rs.user_id = (SELECT me.id FROM me)
      LEFT JOIN public.messages lm ON lm.id = p.last_message_id
     ORDER BY (p.pinned AND p_archived IS NOT TRUE) DESC, p.sort_key DESC, p.id DESC
     LIMIT LEAST(GREATEST(COALESCE(p_limit, 30), 1), 100)
$$;

SET LOCAL check_function_bodies = on;

REVOKE ALL ON FUNCTION public.list_forum_posts(uuid, text, uuid[], text, boolean, integer, timestamptz, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_forum_posts(uuid, text, uuid[], text, boolean, integer, timestamptz, uuid) TO authenticated, service_role;

COMMIT;

-- Policies, in a transaction of their own, each created when absent: a policy statement locks
-- supautils' auth, realtime and storage tables to COMMIT (20261203100001).
BEGIN;

SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.thread_read_state'::regclass
                                              AND polname = 'thread_read_state_select_own') THEN
        CREATE POLICY thread_read_state_select_own ON public.thread_read_state FOR SELECT TO authenticated
            USING (user_id = (SELECT public.get_current_profile_id()));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.thread_read_state'::regclass
                                              AND polname = 'thread_read_state_service_role') THEN
        CREATE POLICY thread_read_state_service_role ON public.thread_read_state TO service_role
            USING (true) WITH CHECK (true);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.forum_post_search'::regclass
                                              AND polname = 'forum_post_search_service_role') THEN
        CREATE POLICY forum_post_search_service_role ON public.forum_post_search
            AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END;
$$;

COMMIT;
