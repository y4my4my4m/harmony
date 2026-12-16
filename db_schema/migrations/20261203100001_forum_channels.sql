-- Forum channels, as Discord's (GUILD_FORUM).
--
-- channels.type 15 is a forum. Its posts are threads: a title, up to 5 tags of the forum and a
-- first message, the starter. A post's parent is the channel's 'started a thread' notice, as a
-- standalone thread's (20261010300001), so a copy on an instance without forums shows a text
-- channel whose notices open the posts as threads. The forum's guidelines are its description.
--
-- forum_settings
--   One row per forum: default_sort ('activity': latest message first, 'creation': newest post
--   first), default_layout ('list', 'gallery'), require_tag, and the default reaction drawn on
--   each post, a unicode emoji or a custom emoji of the server.
--
-- forum_tags
--   Up to 20 per forum: name of 1 to 20 characters, a unicode or server emoji, position, and
--   moderated (only MANAGE_THREADS applies or removes it). Ids are kept on copies, so a post's
--   threads.applied_tags names the same tags on every instance.
--
-- threads
--   applied_tags uuid[]: up to 5 tags of the thread's forum, in order, no repeats; unknown ids
--   are dropped, so a post that arrives before its forum's tags keeps the ones known.
--   pinned: at most one post per forum.
--
-- Permission bit 32, MANAGE_THREADS, appended to permission_bit_names(). It locks, pins, closes
-- and deletes others' threads, edits locked ones and applies moderated tags, in every channel,
-- as Discord's. Thread moderation required MANAGE_CHANNELS before: every role, and every
-- channel and category override allow and deny, holding MANAGE_CHANNELS gains MANAGE_THREADS
-- once, when this migration first names the bit, and a mask without MANAGE_CHANNELS loses a bit
-- 32 stored before then: no earlier version names, grants or reads bit 32, so one stored was
-- written past the client (a raw request of a MANAGE_ROLES holder) and grants nothing. Grants
-- made through 1.9.10 follow the block, which runs once.
--
-- A client's write to server_roles.permissions, or to a channel override's allow and deny,
-- inserted or updated, changes the bits it names: the decimal mask of the
-- harmony-permission-bits preference (Prefer request header, RFC 7240), else bits 0 to 31, the
-- 32 permissions a client before 1.9.10 knows. Every other bit keeps its stored value, none on
-- an insert (keep_unnamed_permission_bits), except MANAGE_THREADS in a write without the
-- preference that changes MANAGE_CHANNELS: it follows MANAGE_CHANNELS. A bit
-- permission_bit_names() does not name is never a client's to write.
--
-- A deleted thread's messages are deleted with it, in every channel, on a host and on a copy
-- (delete_thread_messages), except outside a forum when the thread goes with its parent message:
-- messages_thread_id_fkey then leaves them as top-level messages of the channel.
--
-- Deleting a thread: MANAGE_THREADS or the server's owner, on a server hosted here; its creator
-- while it is unlocked and every message in it is the creator's (threads_delete_authorized).
--
-- Sending (channel_send_permission): a top-level message needs SEND_MESSAGES, and a client sends
-- none in a forum (refuse_forum_top_level_message); a thread reply
-- SEND_MESSAGES_IN_THREADS; the starter of the caller's own new forum post SEND_MESSAGES; any
-- message in a locked thread MANAGE_THREADS.
--
-- create_forum_post(channel, title, tags, message)
--   SECURITY INVOKER. forum_post_open (definer) checks the forum, SEND_MESSAGES, timeout and the
--   tags, and inserts the notice and the thread; the starter is then inserted as the caller, so
--   RLS, AutoMod, slowmode, rules acceptance and channel encryption apply to it as to any
--   message. One transaction: a refused starter leaves no post. Returns {thread_id, message}.
-- set_forum_post_tags(thread, tags), set_forum_post_pinned(thread, pinned)
-- list_forum_posts(channel, sort, tags, query, archived, limit, before_at, before_id)
--   SECURITY INVOKER; RLS of threads, messages and reactions applies. Pinned post first on the
--   first page of open posts. A tag filter matches posts with any of the tags.
-- save_forum_tags(channel, tags jsonb, removed uuid[]), update_forum_settings(...)
--   Manage Channels in the forum of a server hosted here. Queue a channel update for copies and
--   broadcast forum:update on server-structure. save_forum_tags deletes the tags p_removed
--   names and no other.
--
-- Converges by state.

BEGIN;

SET LOCAL lock_timeout = '3s';

-- ---------------------------------------------------------------------------
-- Permission bit 32: MANAGE_THREADS
-- ---------------------------------------------------------------------------

-- Runs before permission_bit_names() names the bit, so exactly once per instance.
DO $$
BEGIN
    IF 'MANAGE_THREADS' = ANY (public.permission_bit_names()) THEN
        RETURN;
    END IF;
    -- An override holding bit 32 alone, in allow or deny, holds nothing without it and goes:
    -- channel_category_permission_overrides_bits_check refuses a template row emptied in place.
    -- Channels lose theirs alike.
    DELETE FROM public.channel_category_permission_overrides
     WHERE ((allow_permissions | deny_permissions) & (1::bigint << 32)) <> 0
       AND ((allow_permissions | deny_permissions) & ~(1::bigint << 32)) = 0;
    DELETE FROM public.channel_permission_overrides
     WHERE ((COALESCE(allow_permissions, 0) | COALESCE(deny_permissions, 0)) & (1::bigint << 32)) <> 0
       AND ((COALESCE(allow_permissions, 0) | COALESCE(deny_permissions, 0)) & ~(1::bigint << 32)) = 0;
    UPDATE public.server_roles
       SET permissions = permissions & ~(1::bigint << 32)
     WHERE (permissions & ((1::bigint << 32) | 4)) = (1::bigint << 32);
    UPDATE public.channel_permission_overrides
       SET allow_permissions = CASE WHEN (COALESCE(allow_permissions, 0) & 4) = 0
                                    THEN allow_permissions & ~(1::bigint << 32) ELSE allow_permissions END,
           deny_permissions = CASE WHEN (COALESCE(deny_permissions, 0) & 4) = 0
                                   THEN deny_permissions & ~(1::bigint << 32) ELSE deny_permissions END
     WHERE (COALESCE(allow_permissions, 0) & ((1::bigint << 32) | 4)) = (1::bigint << 32)
        OR (COALESCE(deny_permissions, 0) & ((1::bigint << 32) | 4)) = (1::bigint << 32);
    UPDATE public.channel_category_permission_overrides
       SET allow_permissions = CASE WHEN (allow_permissions & 4) = 0
                                    THEN allow_permissions & ~(1::bigint << 32) ELSE allow_permissions END,
           deny_permissions = CASE WHEN (deny_permissions & 4) = 0
                                   THEN deny_permissions & ~(1::bigint << 32) ELSE deny_permissions END
     WHERE (allow_permissions & ((1::bigint << 32) | 4)) = (1::bigint << 32)
        OR (deny_permissions & ((1::bigint << 32) | 4)) = (1::bigint << 32);
    UPDATE public.server_roles r
       SET permissions = r.permissions | (1::bigint << 32)
      FROM public.servers s
     WHERE s.id = r.server_id
       AND s.is_local_server IS NOT FALSE
       AND (COALESCE(r.permissions, 0) & 4) <> 0
       AND (r.permissions & (1::bigint << 32)) = 0;
    UPDATE public.channel_permission_overrides o
       SET allow_permissions = CASE WHEN (COALESCE(o.allow_permissions, 0) & 4) <> 0
                                    THEN o.allow_permissions | (1::bigint << 32)
                                    ELSE o.allow_permissions END,
           deny_permissions = CASE WHEN (COALESCE(o.deny_permissions, 0) & 4) <> 0
                                   THEN o.deny_permissions | (1::bigint << 32)
                                   ELSE o.deny_permissions END
     WHERE (COALESCE(o.allow_permissions, 0) & 4) <> 0
        OR (COALESCE(o.deny_permissions, 0) & 4) <> 0;
    -- A category's template with its channels' rows: channel_permissions_synced compares them,
    -- and a new channel of the category receives the template.
    UPDATE public.channel_category_permission_overrides o
       SET allow_permissions = CASE WHEN (o.allow_permissions & 4) <> 0
                                    THEN o.allow_permissions | (1::bigint << 32)
                                    ELSE o.allow_permissions END,
           deny_permissions = CASE WHEN (o.deny_permissions & 4) <> 0
                                   THEN o.deny_permissions | (1::bigint << 32)
                                   ELSE o.deny_permissions END
     WHERE (o.allow_permissions & 4) <> 0
        OR (o.deny_permissions & 4) <> 0;
END;
$$;

-- The locks the DDL below takes on hot tables, taken together in the order a message insert takes
-- them (messages, threads, channels, then the permission tables): an insert waits on messages
-- holding none of the others. Each is the strongest the DDL needs: ACCESS EXCLUSIVE for ALTER
-- TABLE, SHARE ROW EXCLUSIVE for triggers and foreign keys. The backfill above takes row locks
-- only. The policies are in a transaction of their own, at the end.
LOCK TABLE public.messages IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.threads IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public.channels, public.server_roles, public.channel_permission_overrides IN SHARE ROW EXCLUSIVE MODE;

-- Bit order of server_roles.permissions and channel_permission_overrides allow/deny. Index 1
-- is bit 0.
CREATE OR REPLACE FUNCTION public.permission_bit_names()
RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$
    SELECT ARRAY[
        'ADMINISTRATOR','VIEW_CHANNEL','MANAGE_CHANNELS','MANAGE_ROLES',
        'MANAGE_EMOJIS','VIEW_AUDIT_LOG','MANAGE_WEBHOOKS','MANAGE_SERVER',
        'CREATE_INVITE','KICK_MEMBERS','BAN_MEMBERS','TIMEOUT_MEMBERS',
        'SEND_MESSAGES','SEND_MESSAGES_IN_THREADS','CREATE_PUBLIC_THREADS','CREATE_PRIVATE_THREADS',
        'EMBED_LINKS','ATTACH_FILES','ADD_REACTIONS','USE_EXTERNAL_EMOJIS',
        'MENTION_EVERYONE','MANAGE_MESSAGES','READ_MESSAGE_HISTORY','PIN_MESSAGES',
        'CONNECT','SPEAK','STREAM','MUTE_MEMBERS','DEAFEN_MEMBERS','MOVE_MEMBERS',
        'USE_SOUNDBOARD','USE_EXTERNAL_SOUNDS','MANAGE_THREADS']
$$;

-- A client's write changes the permission bits it names; the others keep their stored value, an
-- inserted row none. The named bits are the decimal mask of the harmony-permission-bits
-- preference of the Prefer request header (RFC 7240; PostgREST ignores a preference it does not
-- know), else bits 0 to 31, else, in an insert that sets bit 32 in a mask, bits 0 to 32. A bit
-- from 33 up is named by no client: permission_bit_names() names bits 0 to 32.
-- A client before 1.9.10 builds each mask from the 32 names it knows and sends no preference; in
-- its write MANAGE_THREADS (bit 32) follows MANAGE_CHANNELS (bit 2) where the write changes
-- MANAGE_CHANNELS, as the grant above: in a role's mask, and in an override's allow and deny each.
-- In an override the mask whose MANAGE_CHANNELS changed decides MANAGE_THREADS: the other mask
-- drops a kept bit 32 that would stand in both. A role's mask or an override's allow takes bit 32
-- that way only from a writer who may grant MANAGE_THREADS there (the server's owner, or
-- ADMINISTRATOR or MANAGE_THREADS as a_server_roles_hierarchy_guard and
-- a_channel_overrides_grant_guard read them); from any other it keeps the stored bit 32.
-- request.headers is read inline: the trigger runs as the writer.
CREATE OR REPLACE FUNCTION public.keep_unnamed_permission_bits()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_known CONSTANT bigint := (1::bigint << 33) - 1;
    v_preferred bigint;
    v_named bigint;
    v_old bigint[];
    v_new bigint[];
    v_followed boolean[] := ARRAY[false, false];
    v_carry bigint;
    v_server uuid;
    v_channel uuid;
    v_i integer;
BEGIN
    IF current_user NOT IN ('authenticated', 'anon') OR pg_trigger_depth() > 1 THEN
        RETURN NEW;
    END IF;
    v_preferred := substring(NULLIF(current_setting('request.headers', true), '')::jsonb ->> 'prefer'
                             FROM '(?:^|[,;[:space:]])harmony-permission-bits=([0-9]{1,18})(?:$|[,;[:space:]])')::bigint;
    IF TG_TABLE_NAME = 'server_roles' THEN
        v_new := ARRAY[COALESCE(NEW.permissions, 0)];
        v_old := ARRAY[0::bigint];
        IF TG_OP = 'UPDATE' THEN
            v_old := ARRAY[COALESCE(OLD.permissions, 0)];
        END IF;
    ELSE
        v_new := ARRAY[COALESCE(NEW.allow_permissions, 0), COALESCE(NEW.deny_permissions, 0)];
        v_old := ARRAY[0::bigint, 0::bigint];
        IF TG_OP = 'UPDATE' THEN
            v_old := ARRAY[COALESCE(OLD.allow_permissions, 0), COALESCE(OLD.deny_permissions, 0)];
        END IF;
    END IF;
    IF v_preferred IS NULL AND TG_OP = 'INSERT'
       AND ((v_new[1] | COALESCE(v_new[2], 0)) & (1::bigint << 32)) <> 0 THEN
        v_preferred := (1::bigint << 33) - 1;
    END IF;
    v_named := COALESCE(v_preferred, (1::bigint << 32) - 1) & v_known;
    FOR v_i IN 1 .. cardinality(v_new) LOOP
        IF v_preferred IS NULL AND ((v_new[v_i] # v_old[v_i]) & 4) <> 0 THEN
            v_carry := (v_new[v_i] & 4) << 30;
            IF v_i = 1 AND v_carry <> 0 AND (v_old[v_i] & v_carry) = 0 THEN
                IF TG_TABLE_NAME = 'server_roles' THEN
                    v_server := NEW.server_id;
                ELSE
                    v_channel := NEW.channel_id;
                    SELECT c.server_id INTO v_server FROM public.channels c WHERE c.id = v_channel;
                END IF;
                IF NOT public.caller_outranks_all(v_server)
                   AND NOT (SELECT COALESCE((p ->> 'ADMINISTRATOR')::boolean, false)
                                   OR COALESCE((p ->> 'MANAGE_THREADS')::boolean, false)
                              FROM public.get_user_permissions(public.get_current_profile_id(), v_server, v_channel) p) THEN
                    v_carry := 0;
                END IF;
            END IF;
            v_new[v_i] := (v_new[v_i] & v_named) | (v_old[v_i] & ~v_named & ~(1::bigint << 32)) | v_carry;
            v_followed[v_i] := true;
        ELSE
            v_new[v_i] := (v_new[v_i] & v_named) | (v_old[v_i] & ~v_named);
        END IF;
    END LOOP;
    IF TG_TABLE_NAME = 'server_roles' THEN
        NEW.permissions := v_new[1];
    ELSE
        IF (v_new[1] & v_new[2] & (1::bigint << 32)) <> 0 AND v_followed[1] <> v_followed[2] THEN
            v_i := CASE WHEN v_followed[1] THEN 2 ELSE 1 END;
            v_new[v_i] := v_new[v_i] & ~(1::bigint << 32);
        END IF;
        NEW.allow_permissions := v_new[1];
        NEW.deny_permissions := v_new[2];
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.keep_unnamed_permission_bits() FROM PUBLIC, anon, authenticated;

-- Before a_server_roles_hierarchy_guard and a_channel_overrides_grant_guard, which read the
-- masks as they will be stored.
CREATE OR REPLACE TRIGGER a_server_roles_bits_named
    BEFORE INSERT OR UPDATE OF permissions ON public.server_roles
    FOR EACH ROW EXECUTE FUNCTION public.keep_unnamed_permission_bits();

CREATE OR REPLACE TRIGGER a_channel_overrides_bits_named
    BEFORE INSERT OR UPDATE OF allow_permissions, deny_permissions ON public.channel_permission_overrides
    FOR EACH ROW EXECUTE FUNCTION public.keep_unnamed_permission_bits();

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.forum_settings (
    channel_id uuid PRIMARY KEY REFERENCES public.channels(id) ON DELETE CASCADE,
    default_sort text NOT NULL DEFAULT 'activity',
    default_layout text NOT NULL DEFAULT 'list',
    require_tag boolean NOT NULL DEFAULT false,
    default_reaction_emoji text,
    default_reaction_emoji_id uuid REFERENCES public.emojis(id) ON DELETE SET NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT forum_settings_sort_check CHECK (default_sort IN ('activity', 'creation')),
    CONSTRAINT forum_settings_layout_check CHECK (default_layout IN ('list', 'gallery')),
    CONSTRAINT forum_settings_reaction_check CHECK (
        default_reaction_emoji IS NULL
        OR (char_length(default_reaction_emoji) BETWEEN 1 AND 64 AND default_reaction_emoji !~ '\s')),
    CONSTRAINT forum_settings_one_reaction CHECK (
        default_reaction_emoji IS NULL OR default_reaction_emoji_id IS NULL)
);

CREATE INDEX IF NOT EXISTS idx_forum_settings_reaction_emoji
    ON public.forum_settings(default_reaction_emoji_id) WHERE default_reaction_emoji_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.forum_tags (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    channel_id uuid NOT NULL REFERENCES public.channels(id) ON DELETE CASCADE,
    name text NOT NULL,
    emoji text,
    emoji_id uuid REFERENCES public.emojis(id) ON DELETE SET NULL,
    moderated boolean NOT NULL DEFAULT false,
    position integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT forum_tags_name_length_check CHECK (char_length(name) BETWEEN 1 AND 20),
    CONSTRAINT forum_tags_emoji_check CHECK (
        emoji IS NULL OR (char_length(emoji) BETWEEN 1 AND 64 AND emoji !~ '\s')),
    CONSTRAINT forum_tags_one_emoji CHECK (emoji IS NULL OR emoji_id IS NULL)
);

CREATE INDEX IF NOT EXISTS idx_forum_tags_channel ON public.forum_tags(channel_id, position);
CREATE INDEX IF NOT EXISTS idx_forum_tags_emoji ON public.forum_tags(emoji_id) WHERE emoji_id IS NOT NULL;

CREATE OR REPLACE TRIGGER sanitize_forum_tag_name_trigger
    BEFORE INSERT OR UPDATE ON public.forum_tags
    FOR EACH ROW EXECUTE FUNCTION public.sanitize_entity_name('20', 'required');

ALTER TABLE public.forum_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.forum_tags ENABLE ROW LEVEL SECURITY;

-- Clients read; RPCs and federation write.
REVOKE ALL ON TABLE public.forum_settings, public.forum_tags FROM anon, authenticated;
GRANT SELECT ON TABLE public.forum_settings, public.forum_tags TO anon, authenticated;
GRANT ALL ON TABLE public.forum_settings, public.forum_tags TO service_role;

ALTER TABLE public.threads ADD COLUMN IF NOT EXISTS applied_tags uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE public.threads ADD COLUMN IF NOT EXISTS pinned boolean NOT NULL DEFAULT false;
-- Described in 20261203100002, which adds it too: this file's thread triggers read it from the
-- moment it commits.
ALTER TABLE public.threads ADD COLUMN IF NOT EXISTS auto_archived boolean NOT NULL DEFAULT false;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conname = 'threads_applied_tags_limit' AND conrelid = 'public.threads'::regclass) THEN
        ALTER TABLE public.threads
            ADD CONSTRAINT threads_applied_tags_limit CHECK (cardinality(applied_tags) <= 5);
    END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_forum_pinned ON public.threads(channel_id) WHERE pinned;

-- ---------------------------------------------------------------------------
-- Channel and thread rules
-- ---------------------------------------------------------------------------

-- A local channel neither becomes nor stops being a forum: its messages are notices of posts, or
-- messages with no post. A copy follows its host.
CREATE OR REPLACE FUNCTION public.guard_forum_channel_type()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.is_remote IS NOT TRUE
       AND (OLD.type = 15) IS DISTINCT FROM (NEW.type = 15) THEN
        RAISE EXCEPTION 'a channel cannot be changed to or from a forum' USING ERRCODE = '22023';
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER a_channels_forum_type
    BEFORE UPDATE OF type ON public.channels
    FOR EACH ROW EXECUTE FUNCTION public.guard_forum_channel_type();

CREATE OR REPLACE FUNCTION public.seed_forum_settings()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    INSERT INTO public.forum_settings (channel_id) VALUES (NEW.id)
    ON CONFLICT (channel_id) DO NOTHING;
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.seed_forum_settings() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER z_channels_forum_settings
    AFTER INSERT OR UPDATE OF type ON public.channels
    FOR EACH ROW WHEN (NEW.type = 15)
    EXECUTE FUNCTION public.seed_forum_settings();

INSERT INTO public.forum_settings (channel_id)
SELECT c.id FROM public.channels c WHERE c.type = 15
ON CONFLICT (channel_id) DO NOTHING;

-- Threads of a forum open through forum_post_open, through federation (ap_id set), or as
-- service_role. Runs as the writer: within a definer function current_user is its owner, so
-- create_thread and create_channel_thread open no thread in a forum. applied_tags keeps tags of the thread's forum, in order, without repeats;
-- pinned holds only in a forum.
CREATE OR REPLACE FUNCTION public.apply_forum_thread_rules()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_forum boolean;
BEGIN
    SELECT c.type = 15 INTO v_forum FROM public.channels c WHERE c.id = NEW.channel_id;

    -- Read inline: the trigger runs as the writer, who cannot execute is_history_import().
    IF TG_OP = 'INSERT' AND v_forum IS TRUE AND NEW.ap_id IS NULL
       AND current_setting('harmony.history_import', true) IS DISTINCT FROM 'true'
       AND COALESCE(current_setting('harmony.forum_post_open', true), '') <> 'on'
       AND current_user <> 'service_role' THEN
        RAISE EXCEPTION 'a forum post opens through create_forum_post' USING ERRCODE = '42501';
    END IF;

    IF v_forum IS NOT TRUE THEN
        NEW.applied_tags := '{}';
        NEW.pinned := false;
        RETURN NEW;
    END IF;

    IF TG_OP = 'INSERT' OR NEW.applied_tags IS DISTINCT FROM OLD.applied_tags THEN
        SELECT COALESCE(array_agg(k.id ORDER BY k.first), '{}')
          INTO NEW.applied_tags
          FROM (SELECT a.id, min(a.ord) AS first
                  FROM unnest(COALESCE(NEW.applied_tags, '{}')) WITH ORDINALITY AS a(id, ord)
                  JOIN public.forum_tags ft ON ft.id = a.id AND ft.channel_id = NEW.channel_id
                 GROUP BY a.id) k;
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.apply_forum_thread_rules() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER a_threads_forum_rules
    BEFORE INSERT OR UPDATE OF applied_tags, pinned, channel_id ON public.threads
    FOR EACH ROW EXECUTE FUNCTION public.apply_forum_thread_rules();

-- A deleted tag leaves the posts that carry it. Copies apply the deletion from the forum's own
-- update, so the cascade queues no thread update (trigger_queue_thread_federation), and the
-- forum's one forum:update stands for the posts' changes: under harmony.forum_tag_cascade a post
-- broadcasts nothing (broadcast_thread_change) and takes no THREAD_UPDATE stamp
-- (stamp_thread_state_change). The settings RPCs of a forum hosted here send it
-- (forum_changed); on a copy this trigger does. 5,000 tagged posts, supabase/postgres 15.8.1.060
-- with the realtime.send stub of scripts/test-db/supabase-compat.sql: 0.8 to 0.9 s, against 1.0
-- to 1.6 s with a broadcast and a stamp per post (broadcast_thread_change 0.68 s of it).
CREATE OR REPLACE FUNCTION public.forum_tag_deleted()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_posts integer;
BEGIN
    PERFORM set_config('harmony.forum_tag_cascade', 'on', true);
    UPDATE public.threads
       SET applied_tags = array_remove(applied_tags, OLD.id)
     WHERE channel_id = OLD.channel_id
       AND applied_tags @> ARRAY[OLD.id];
    GET DIAGNOSTICS v_posts = ROW_COUNT;
    PERFORM set_config('harmony.forum_tag_cascade', '', true);
    IF v_posts > 0 AND EXISTS (SELECT 1 FROM public.channels c JOIN public.servers s ON s.id = c.server_id
                                WHERE c.id = OLD.channel_id AND s.is_local_server IS NOT TRUE) THEN
        PERFORM public.forum_changed(OLD.channel_id);
    END IF;
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.forum_tag_deleted() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER z_forum_tags_deleted
    AFTER DELETE ON public.forum_tags
    FOR EACH ROW EXECUTE FUNCTION public.forum_tag_deleted();

-- As 20261109600001's guard. Inserted rows also start untagged and unpinned. Changing the lock,
-- or anything of a locked thread, needs MANAGE_THREADS.
CREATE OR REPLACE FUNCTION public.guard_thread_client_write()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_server uuid;
BEGIN
    IF current_user NOT IN ('authenticated', 'anon') OR pg_trigger_depth() > 1 THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NOT EXISTS (SELECT 1 FROM public.messages m
                        WHERE m.id = NEW.parent_message_id AND m.channel_id = NEW.channel_id) THEN
            RAISE EXCEPTION 'a thread starts from a message of its channel' USING ERRCODE = '42501';
        END IF;
        NEW.ap_id := NULL;
        NEW.federation_status := 'pending';
        NEW.message_count := 0;
        NEW.member_count := 0;
        NEW.last_message_id := NULL;
        NEW.last_message_at := NULL;
        NEW.applied_tags := '{}';
        NEW.pinned := false;
        RETURN NEW;
    END IF;
    IF (to_jsonb(NEW) - ARRAY['name', 'archived', 'archived_at', 'locked', 'auto_archive_duration', 'updated_at'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['name', 'archived', 'archived_at', 'locked', 'auto_archive_duration', 'updated_at']) THEN
        RAISE EXCEPTION 'a client changes only a thread''s name, archive state, lock and archive duration'
            USING ERRCODE = '42501';
    END IF;
    IF NEW.locked IS DISTINCT FROM OLD.locked OR OLD.locked IS TRUE THEN
        SELECT c.server_id INTO v_server FROM public.channels c WHERE c.id = NEW.channel_id;
        IF NOT public.has_permission(public.get_current_profile_id(), v_server, 'MANAGE_THREADS', NEW.channel_id) THEN
            RAISE EXCEPTION 'locking a thread, or changing a locked one, needs MANAGE_THREADS'
                USING ERRCODE = '42501';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

-- True when every message of thread p_thread_id but the server's own rows is p_user_id's. Reads
-- past messages' policies: a history cutoff hides no reply from it.
CREATE OR REPLACE FUNCTION harmony_private.thread_holds_only(p_thread_id uuid, p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT NOT EXISTS (SELECT 1 FROM public.messages m
                        WHERE m.thread_id = p_thread_id
                          AND m.is_system IS NOT TRUE
                          AND m.user_id IS DISTINCT FROM p_user_id)
$$;

REVOKE ALL ON FUNCTION harmony_private.thread_holds_only(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harmony_private.thread_holds_only(uuid, uuid) TO authenticated, service_role;

-- A deleted thread takes its messages, on a host and on a copy. In a forum the post's own
-- 'started a thread' notice goes too (metadata thread_id names the post): a forum shows none.
-- Outside a forum a thread that goes with its parent message (threads_parent_message_id_fkey: the
-- parent row is gone when this runs) leaves its messages to messages_thread_id_fkey, which keeps
-- them as top-level messages of the channel.
--
-- One DELETE under harmony.history_import: the rows broadcast and federate nothing
-- (20261110900004). thread:delete (broadcast_thread_change) and the thread's Delete
-- (trigger_queue_thread_delete_federation) stand for them; a copy on 1.9.10 deletes them by this
-- trigger, a copy on an older version keeps them as messages of its channel. A message of the
-- thread that another thread starts from goes first, outside the flag: that thread goes with its
-- parent message as anywhere else, with its own broadcast and Delete.
--
-- AFTER DELETE: while the thread row is there, thread_message_delete_handler writes it and
-- delete_emptied_thread deletes it, and the outer DELETE fails on the changed row.
CREATE OR REPLACE FUNCTION public.delete_thread_messages()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_forum boolean;
    v_import text := current_setting('harmony.history_import', true);
BEGIN
    SELECT c.type = 15 INTO v_forum FROM public.channels c WHERE c.id = OLD.channel_id;
    -- The channel is gone: its messages cascade from it.
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    IF v_forum IS NOT TRUE
       AND NOT EXISTS (SELECT 1 FROM public.messages m WHERE m.id = OLD.parent_message_id) THEN
        RETURN NULL;
    END IF;

    DELETE FROM public.messages m
     WHERE m.thread_id = OLD.id
       AND EXISTS (SELECT 1 FROM public.threads n WHERE n.parent_message_id = m.id);
    PERFORM set_config('harmony.history_import', 'true', true);
    DELETE FROM public.messages m WHERE m.thread_id = OLD.id;
    IF v_forum THEN
        DELETE FROM public.messages m
         WHERE m.id = OLD.parent_message_id
           AND m.is_system IS TRUE
           AND m.metadata ->> 'type' = 'thread_created'
           AND m.metadata ->> 'thread_id' = OLD.id::text;
    END IF;
    PERFORM set_config('harmony.history_import', COALESCE(v_import, ''), true);
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_thread_messages() FROM PUBLIC, anon, authenticated;

-- A forum post goes with its 'started a thread' notice (threads_parent_message_id_fkey), so a
-- client deletes the notice of a post that exists under threads_delete_authorized's rule. The
-- post's own delete removes the notice below a trigger.
CREATE OR REPLACE FUNCTION public.guard_forum_notice_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_me uuid;
    v_thread public.threads%ROWTYPE;
    v_server public.servers%ROWTYPE;
BEGIN
    IF current_user NOT IN ('authenticated', 'anon') OR pg_trigger_depth() > 1 THEN
        RETURN OLD;
    END IF;
    SELECT t.* INTO v_thread
      FROM public.threads t
      JOIN public.channels c ON c.id = t.channel_id AND c.type = 15
     WHERE t.parent_message_id = OLD.id;
    IF NOT FOUND THEN
        RETURN OLD;
    END IF;
    v_me := public.get_current_profile_id();
    SELECT s.* INTO v_server
      FROM public.channels c JOIN public.servers s ON s.id = c.server_id
     WHERE c.id = v_thread.channel_id;
    IF (v_thread.created_by = v_me AND v_thread.locked IS NOT TRUE
        AND harmony_private.thread_holds_only(v_thread.id, v_thread.created_by))
       OR (v_server.is_local_server
           AND (v_server.owner = v_me
                OR public.has_permission(v_me, v_server.id, 'MANAGE_THREADS', v_thread.channel_id))) THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'a forum post''s notice goes with its post: deleting it needs MANAGE_THREADS'
        USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION public.guard_forum_notice_delete() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER a_messages_forum_notice_delete
    BEFORE DELETE ON public.messages
    FOR EACH ROW
    WHEN (OLD.is_system IS TRUE AND OLD.thread_id IS NULL AND (OLD.metadata ->> 'type') = 'thread_created')
    EXECUTE FUNCTION public.guard_forum_notice_delete();

-- ---------------------------------------------------------------------------
-- Sending
-- ---------------------------------------------------------------------------

-- A forum's messages are its posts'. A client writes none outside a post; the forum's own rows are
-- the server's "started a thread" notices. Runs before AutoMod (trg_moderate_message).
CREATE OR REPLACE FUNCTION public.refuse_forum_top_level_message()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF current_user IN ('authenticated', 'anon') AND pg_trigger_depth() = 1
       AND NEW.thread_id IS NULL AND NEW.channel_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM public.channels c WHERE c.id = NEW.channel_id AND c.type = 15) THEN
        RAISE EXCEPTION 'a forum takes messages in its posts' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.refuse_forum_top_level_message() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER a_messages_forum_top_level
    BEFORE INSERT ON public.messages
    FOR EACH ROW EXECUTE FUNCTION public.refuse_forum_top_level_message();

-- Permission a message of p_user_id in thread p_thread_id needs, for a writer who views the
-- thread's channel. A top-level message: SEND_MESSAGES. The creator's first message in its own
-- forum post is the starter: SEND_MESSAGES, also after another member's reply arrived first (a
-- federated post settled from a stub). Any message in a locked thread: MANAGE_THREADS. Any other,
-- and a thread that does not exist: SEND_MESSAGES_IN_THREADS. A reply in an unlocked thread by
-- anyone but a forum post's creator reads nothing more than the thread and its channel.
CREATE OR REPLACE FUNCTION harmony_private.thread_send_permission(p_thread_id uuid, p_user_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT CASE
        WHEN p_thread_id IS NULL THEN 'SEND_MESSAGES'
        WHEN t.locked IS NOT TRUE
             AND (c.type = 15 AND t.created_by = p_user_id
                  AND (t.message_count = 0
                       OR NOT EXISTS (SELECT 1 FROM public.messages m
                                       WHERE m.thread_id = t.id AND m.user_id = p_user_id))) IS NOT TRUE
            THEN 'SEND_MESSAGES_IN_THREADS'
        WHEN t.locked IS TRUE THEN 'MANAGE_THREADS'
        ELSE 'SEND_MESSAGES'
    END
      FROM (SELECT 1) one
      LEFT JOIN public.threads t ON t.id = p_thread_id
      LEFT JOIN public.channels c ON c.id = t.channel_id
$$;

REVOKE ALL ON FUNCTION harmony_private.thread_send_permission(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harmony_private.thread_send_permission(uuid, uuid) TO authenticated, service_role;

-- The permission messages_insert_member asks: 1.9.9's until the policies' transaction, at the end,
-- states this file's.
DO $$
BEGIN
    IF to_regprocedure('public.channel_send_permission(uuid, uuid)') IS NULL THEN
        CREATE FUNCTION public.channel_send_permission(p_thread_id uuid, p_user_id uuid)
        RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
        AS $f$ SELECT CASE WHEN p_thread_id IS NULL THEN 'SEND_MESSAGES' ELSE 'SEND_MESSAGES_IN_THREADS' END $f$;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.channel_send_permission(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.channel_send_permission(uuid, uuid) TO authenticated, service_role;

-- As 20261117900002_matrix_authors.sql, with the mirror of messages_insert_member asking
-- channel_send_permission.
CREATE OR REPLACE FUNCTION public.automod_check_message(p_msg public.messages, p_op text, p_invoker text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_internal boolean := p_invoker IN ('postgres', 'supabase_admin');
    v_client boolean := p_invoker IN ('authenticated', 'anon');
    v_author uuid := p_msg.user_id;
    v_channel_id uuid;
    v_server_id uuid;
    v_category uuid;
    v_owner uuid;
    v_is_local_server boolean;
    v_enabled boolean;
    v_compiled jsonb;
    v_alert_channel uuid;
    v_timeout_until timestamptz;
    v_mask bigint := 0;
    v_role_ids uuid[] := '{}'::uuid[];
    v_default_role uuid;
    v_encrypted boolean := p_msg.encrypted IS TRUE;
    v_content jsonb := CASE WHEN jsonb_typeof(p_msg.content) = 'array' THEN p_msg.content ELSE '[]'::jsonb END;
    v_raw text;
    v_urls text[];
    v_files integer;
    v_mention_users text[];
    v_mention_roles text[];
    v_norm text;
    v_subject text;
    v_hosts text[];
    v_hosts_done boolean := false;
    v_new_member boolean;
    v_account_created timestamptz;
    v_joined timestamptz;
    v_rule jsonb;
    v_cfg jsonb;
    v_type text;
    v_hit text;
    v_re text;
    v_count integer;
    v_matches jsonb := '[]'::jsonb;
    v_block jsonb;
    v_event_type text := CASE WHEN p_op = 'UPDATE' THEN 'edit' ELSE 'message' END;
    v_mentions integer;
    v_window integer;
    v_limit integer;
    v_host text;
    v_domain text;
    v_listed boolean;
    v_fp bigint;
    v_track_antispam boolean := false;
    v_track_server boolean := false;
    v_bots_exempt boolean;
    -- 'discord:<id>' or 'matrix:<mxid>', and its name, when a bridge bot relays a remote author.
    v_relayed text;
    v_relayed_name text;
    -- automod_recent_activity.user_id of the author: the profile, or md5(v_relayed) as a uuid.
    v_counted uuid := p_msg.user_id;
    -- A slash command follow-up: judged as the invoker's, not counted as a new message of theirs.
    v_followup boolean := false;
    v_discord_created timestamptz;
    m jsonb;
BEGIN
    IF pg_trigger_depth() < 1 THEN
        RAISE EXCEPTION 'automod_check_message runs only from the messages trigger'
            USING ERRCODE = '42501';
    END IF;

    IF v_internal AND p_msg.is_system IS TRUE THEN
        RETURN true;
    END IF;
    IF v_author IS NULL AND p_msg.bot_id IS NULL THEN
        RETURN true;
    END IF;
    IF p_op = 'UPDATE' THEN
        IF p_msg.is_deleted IS TRUE
           OR current_setting('harmony.silent_content_update', true) = 'true' THEN
            RETURN true;
        END IF;
        -- Moderators editing someone else's row are not evaluated.
        IF v_client AND v_author IS DISTINCT FROM public.get_current_profile_id() THEN
            RETURN true;
        END IF;
    END IF;

    -- A bot's answer to a slash command is the invoker's message (20261110400001).
    IF v_author IS NULL AND p_msg.bot_id IS NOT NULL AND NOT v_internal
       AND (p_msg.metadata #>> '{interaction,user_id}')
           ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        SELECT p.id INTO v_author
          FROM public.profiles p
         WHERE p.id = (p_msg.metadata #>> '{interaction,user_id}')::uuid;
        v_counted := v_author;
        v_followup := (p_msg.metadata #>> '{interaction,followup}') IS NOT DISTINCT FROM 'true';
    END IF;

    IF v_author IS NOT NULL AND NOT v_internal THEN
        v_track_antispam := public.antispam_check_local_author(v_author, 'message', v_content, p_op);
    END IF;

    -- EXIT evaluation allows the row; the recent-activity row is written after it.
    <<evaluation>>
    BEGIN
        v_channel_id := p_msg.channel_id;
        IF v_channel_id IS NULL AND p_msg.thread_id IS NOT NULL THEN
            SELECT t.channel_id INTO v_channel_id FROM public.threads t WHERE t.id = p_msg.thread_id;
        END IF;
        IF v_channel_id IS NULL THEN
            EXIT evaluation;
        END IF;

        SELECT c.server_id, c.category, s.owner, s.is_local_server,
               st.enabled, st.compiled, st.alert_channel_id, t.until
          INTO v_server_id, v_category, v_owner, v_is_local_server,
               v_enabled, v_compiled, v_alert_channel, v_timeout_until
          FROM public.channels c
          JOIN public.servers s ON s.id = c.server_id
          LEFT JOIN public.server_automod_settings st ON st.server_id = c.server_id
          LEFT JOIN public.server_member_timeouts t
                 ON t.server_id = c.server_id AND t.user_id = v_author AND t.until > now()
         WHERE c.id = v_channel_id;

        IF NOT FOUND OR v_is_local_server IS NOT TRUE THEN
            v_server_id := NULL;
            EXIT evaluation;
        END IF;

        IF v_timeout_until IS NOT NULL
           AND (NOT v_client OR v_author = public.get_current_profile_id()) THEN
            RAISE EXCEPTION 'MEMBER_TIMED_OUT:%', floor(extract(epoch FROM v_timeout_until))::bigint
                USING ERRCODE = 'P0001',
                      HINT = format('You are timed out in this server until %s.', v_timeout_until);
        END IF;

        IF v_enabled IS NOT TRUE OR jsonb_array_length(COALESCE(v_compiled -> 'rules', '[]'::jsonb)) = 0 THEN
            EXIT evaluation;
        END IF;

        IF v_author IS NULL THEN
            v_bots_exempt := COALESCE((v_compiled ->> 'exempt_bots')::boolean, true);
            IF NOT v_internal
               AND jsonb_typeof(p_msg.metadata -> 'discord_user') = 'object'
               AND (p_msg.metadata #>> '{discord_user,id}') ~ '^[0-9]{1,20}$'
               AND EXISTS (SELECT 1 FROM public.bots b WHERE b.id = p_msg.bot_id AND b.bot_type = 'bridge') THEN
                v_relayed := 'discord:' || (p_msg.metadata #>> '{discord_user,id}');
                v_relayed_name := left(regexp_replace(
                    COALESCE(NULLIF(btrim(p_msg.metadata #>> '{discord_user,username}'), ''),
                             NULLIF(btrim(p_msg.metadata #>> '{discord_user,display_name}'), ''),
                             p_msg.metadata #>> '{discord_user,id}'),
                    '[[:cntrl:]]', ' ', 'g'), 100);
                v_counted := md5(v_relayed)::uuid;
            -- A Matrix author of a Matrix bridge bot (20261117900002).
            ELSIF NOT v_internal
               AND jsonb_typeof(p_msg.metadata -> 'matrix_user') = 'object'
               AND (p_msg.metadata #>> '{matrix_user,id}') ~ '^@[^:[:space:][:cntrl:]]+:[^[:space:][:cntrl:]]+$'
               AND EXISTS (SELECT 1 FROM public.bots b WHERE b.id = p_msg.bot_id AND b.bridge_platform = 'matrix') THEN
                v_relayed := 'matrix:' || (p_msg.metadata #>> '{matrix_user,id}');
                v_relayed_name := left(regexp_replace(
                    COALESCE(NULLIF(btrim(p_msg.metadata #>> '{matrix_user,username}'), ''),
                             NULLIF(btrim(p_msg.metadata #>> '{matrix_user,display_name}'), ''),
                             p_msg.metadata #>> '{matrix_user,id}'),
                    '[[:cntrl:]]', ' ', 'g'), 100);
                v_counted := md5(v_relayed)::uuid;
            ELSIF v_bots_exempt THEN
                EXIT evaluation;
            END IF;
        ELSE
            IF v_author = v_owner THEN
                EXIT evaluation;
            END IF;
            SELECT COALESCE(bit_or(sr.permissions), 0),
                   COALESCE(array_agg(sr.id), '{}'),
                   (array_agg(sr.id) FILTER (WHERE sr.is_default))[1]
              INTO v_mask, v_role_ids, v_default_role
              FROM public.server_roles sr
             WHERE sr.server_id = v_server_id
               AND (sr.is_default
                    OR sr.id IN (SELECT ur.role_id FROM public.user_roles ur
                                  WHERE ur.user_id = v_author AND ur.server_id = v_server_id));
            -- ADMINISTRATOR (bit 0) or MANAGE_SERVER (bit 7).
            IF (v_mask & 129) <> 0 THEN
                EXIT evaluation;
            END IF;
        END IF;

        v_track_server := p_op = 'INSERT' AND v_counted IS NOT NULL AND NOT v_internal AND NOT v_followup
                          AND COALESCE((v_compiled ->> 'track')::boolean, false);

        -- A masked link's label is text (20261030900001).
        SELECT string_agg(CASE WHEN e ->> 'type' = 'text' THEN e ->> 'text' ELSE e ->> 'label' END, E'\n')
                   FILTER (WHERE (e ->> 'type' = 'text' AND e ->> 'text' IS NOT NULL)
                              OR (e ->> 'type' = 'url' AND jsonb_typeof(e -> 'label') = 'string')),
               array_agg(e ->> 'url') FILTER (WHERE e ->> 'type' IN ('url', 'embed') AND e ->> 'url' IS NOT NULL),
               count(*) FILTER (WHERE e ->> 'type' = 'file'),
               array_agg(DISTINCT COALESCE(e ->> 'userId', (e ->> 'username') || '@' || COALESCE(e ->> 'domain', '')))
                   FILTER (WHERE e ->> 'type' = 'mention'),
               array_agg(DISTINCT e ->> 'roleId') FILTER (WHERE e ->> 'type' = 'role_mention' AND e ->> 'roleId' IS NOT NULL)
          INTO v_raw, v_urls, v_files, v_mention_users, v_mention_roles
          FROM jsonb_array_elements(v_content) e;

        v_mentions := COALESCE(cardinality(v_mention_users), 0) + COALESCE(cardinality(v_mention_roles), 0);

        FOR v_rule IN SELECT r FROM jsonb_array_elements(v_compiled -> 'rules') r LOOP
            v_type := v_rule ->> 'type';
            v_cfg := v_rule -> 'c';
            v_hit := NULL;

            IF (v_rule -> 'xc') ? v_channel_id::text
               OR (v_category IS NOT NULL AND (v_rule -> 'xc') ? v_category::text) THEN
                CONTINUE;
            END IF;
            IF v_author IS NOT NULL AND jsonb_array_length(v_rule -> 'xr') > 0
               AND (v_rule -> 'xr') ?| v_role_ids::text[] THEN
                CONTINUE;
            END IF;
            IF v_author IS NULL AND v_relayed IS NULL AND v_type IN ('message_flood', 'duplicate_spam', 'new_member') THEN
                CONTINUE;
            END IF;
            -- Under exempt_bots a relayed author meets the author rules alone.
            IF v_relayed IS NOT NULL AND v_bots_exempt
               AND v_type NOT IN ('mention_spam', 'message_flood', 'duplicate_spam', 'new_member') THEN
                CONTINUE;
            END IF;

            IF v_type IN ('keyword', 'keyword_preset') THEN
                CONTINUE WHEN v_encrypted OR v_raw IS NULL;
                IF v_norm IS NULL THEN
                    v_norm := public.automod_normalize(v_raw);
                END IF;
                v_subject := v_norm;
                IF v_cfg ? 'allow' THEN
                    v_subject := regexp_replace(v_subject, v_cfg ->> 'allow', ' ', 'g');
                END IF;
                IF v_cfg ? 'pattern' AND v_subject ~ (v_cfg ->> 'pattern') THEN
                    v_hit := (regexp_match(v_subject, v_cfg ->> 'pattern'))[1];
                    v_hit := COALESCE(v_hit, 'keyword');
                END IF;
                IF v_hit IS NULL AND v_cfg ? 'regex' THEN
                    FOR v_re IN SELECT jsonb_array_elements_text(v_cfg -> 'regex') LOOP
                        IF v_raw ~* v_re THEN
                            v_hit := COALESCE((regexp_match(v_raw, v_re, 'i'))[1], 'regex');
                        ELSIF v_subject ~* v_re THEN
                            v_hit := COALESCE((regexp_match(v_subject, v_re, 'i'))[1], 'regex');
                        END IF;
                        EXIT WHEN v_hit IS NOT NULL;
                    END LOOP;
                END IF;

            ELSIF v_type = 'mention_spam' THEN
                CONTINUE WHEN v_mentions = 0;
                IF v_mentions > (v_cfg ->> 'max_mentions')::integer THEN
                    v_hit := v_mentions || ' mentions';
                ELSIF (v_cfg ->> 'block_everyone_without_permission')::boolean
                      AND (v_default_role::text = ANY (COALESCE(v_mention_roles, '{}'))
                           OR 'here' = ANY (COALESCE(v_mention_roles, '{}')))
                      AND v_author IS NOT NULL
                      AND NOT public.has_permission(v_author, v_server_id, 'MENTION_EVERYONE', v_channel_id) THEN
                    v_hit := CASE WHEN v_default_role::text = ANY (COALESCE(v_mention_roles, '{}'))
                                  THEN '@everyone' ELSE '@here' END;
                ELSIF p_op = 'INSERT' AND v_counted IS NOT NULL AND NOT v_internal
                      AND (v_cfg ->> 'window_mentions')::integer > 0 THEN
                    v_window := (v_cfg ->> 'window_seconds')::integer;
                    SELECT COALESCE(sum(ra.mentions), 0) INTO v_count
                      FROM public.automod_recent_activity ra
                     WHERE ra.user_id = v_counted
                       AND ra.created_at > now() - make_interval(secs => v_window)
                       AND ra.server_id = v_server_id;
                    IF v_count + v_mentions > (v_cfg ->> 'window_mentions')::integer THEN
                        v_hit := (v_count + v_mentions) || ' mentions in ' || v_window || ' s';
                    END IF;
                END IF;

            ELSIF v_type = 'message_flood' THEN
                CONTINUE WHEN p_op <> 'INSERT' OR v_internal OR v_followup;
                v_limit := (v_cfg ->> 'max_messages')::integer;
                v_window := (v_cfg ->> 'window_seconds')::integer;
                SELECT count(*) INTO v_count
                  FROM (SELECT 1
                          FROM public.automod_recent_activity ra
                         WHERE ra.user_id = v_counted
                           AND ra.created_at > now() - make_interval(secs => v_window)
                           AND ra.server_id = v_server_id
                         LIMIT v_limit) r;
                IF v_count >= v_limit THEN
                    v_hit := v_limit || ' messages in ' || v_window || ' s';
                END IF;

            ELSIF v_type = 'duplicate_spam' THEN
                CONTINUE WHEN p_op <> 'INSERT' OR v_internal OR v_followup OR v_encrypted OR v_raw IS NULL
                           OR char_length(btrim(v_raw)) < (v_cfg ->> 'min_length')::integer;
                IF v_norm IS NULL THEN
                    v_norm := public.automod_normalize(v_raw);
                END IF;
                v_fp := hashtextextended(v_norm, 0);
                SELECT count(DISTINCT f.channel_id) INTO v_count
                  FROM (SELECT ra.channel_id
                          FROM public.automod_recent_activity ra
                         WHERE ra.user_id = v_counted
                           AND ra.created_at > now() - make_interval(secs => (v_cfg ->> 'window_seconds')::integer)
                           AND ra.server_id = v_server_id
                           AND ra.fp = v_fp
                           AND ra.channel_id <> v_channel_id
                         LIMIT 100) f;
                IF v_count >= (v_cfg ->> 'max_channels')::integer THEN
                    v_hit := 'same message in ' || (v_count + 1) || ' channels';
                END IF;

            ELSIF v_type = 'invites' THEN
                CONTINUE WHEN v_encrypted OR (v_raw IS NULL AND v_urls IS NULL);
                v_hit := public.automod_foreign_invite(v_raw, v_urls, v_server_id);

            ELSIF v_type = 'links' THEN
                CONTINUE WHEN v_encrypted OR (v_raw IS NULL AND v_urls IS NULL);
                IF NOT v_hosts_done THEN
                    v_hosts := public.automod_link_hosts(v_raw, v_urls);
                    v_hosts_done := true;
                END IF;
                FOREACH v_host IN ARRAY v_hosts LOOP
                    v_listed := false;
                    FOR v_domain IN SELECT jsonb_array_elements_text(v_cfg -> 'domains') LOOP
                        IF v_host = v_domain OR right(v_host, char_length(v_domain) + 1) = '.' || v_domain THEN
                            v_listed := true;
                            EXIT;
                        END IF;
                    END LOOP;
                    IF (v_cfg ->> 'mode' = 'allow_list' AND NOT v_listed)
                       OR (v_cfg ->> 'mode' = 'block_list' AND v_listed) THEN
                        v_hit := v_host;
                        EXIT;
                    END IF;
                END LOOP;

            ELSIF v_type = 'new_member' THEN
                IF v_new_member IS NULL AND v_relayed LIKE 'matrix:%' THEN
                    -- Matrix carries no account or membership age: the rule does not apply.
                    v_new_member := false;
                ELSIF v_new_member IS NULL AND v_relayed IS NOT NULL THEN
                    -- Membership age from discord_user.joined_at; without one the rule does
                    -- not apply. Account age from the Discord id: snowflake bits 63..22 are
                    -- milliseconds since 2015-01-01T00:00:00Z (1420070400000 Unix ms).
                    BEGIN
                        v_joined := (p_msg.metadata #>> '{discord_user,joined_at}')::timestamptz;
                    EXCEPTION WHEN data_exception THEN
                        v_joined := NULL;
                    END;
                    v_discord_created := to_timestamp(((floor(
                        (p_msg.metadata #>> '{discord_user,id}')::numeric / 4194304) + 1420070400000) / 1000)::double precision);
                    v_new_member := COALESCE(v_joined IS NOT NULL AND (
                        ((v_cfg ->> 'min_account_age_minutes')::integer > 0
                         AND v_discord_created > now() - make_interval(mins => (v_cfg ->> 'min_account_age_minutes')::integer))
                        OR ((v_cfg ->> 'min_membership_minutes')::integer > 0
                            AND v_joined > now() - make_interval(mins => (v_cfg ->> 'min_membership_minutes')::integer))), false);
                ELSIF v_new_member IS NULL THEN
                    SELECT p.created_at INTO v_account_created FROM public.profiles p WHERE p.id = v_author;
                    SELECT us.created_at INTO v_joined
                      FROM public.user_servers us
                     WHERE us.user_id = v_author AND us.server_id = v_server_id;
                    v_new_member :=
                        ((v_cfg ->> 'min_account_age_minutes')::integer > 0
                         AND v_account_created > now() - make_interval(mins => (v_cfg ->> 'min_account_age_minutes')::integer))
                        OR ((v_cfg ->> 'min_membership_minutes')::integer > 0
                            AND v_joined > now() - make_interval(mins => (v_cfg ->> 'min_membership_minutes')::integer));
                    v_new_member := COALESCE(v_new_member, false);
                END IF;
                CONTINUE WHEN NOT v_new_member;
                IF (v_cfg ->> 'restrict_attachments')::boolean AND v_files > 0 THEN
                    v_hit := 'attachment';
                ELSIF (v_cfg ->> 'restrict_mentions')::boolean AND v_mentions > 0 THEN
                    v_hit := 'mention';
                ELSIF (v_cfg ->> 'restrict_links')::boolean AND NOT v_encrypted
                      AND (v_raw IS NOT NULL OR v_urls IS NOT NULL) THEN
                    IF NOT v_hosts_done THEN
                        v_hosts := public.automod_link_hosts(v_raw, v_urls);
                        v_hosts_done := true;
                    END IF;
                    IF cardinality(v_hosts) > 0 THEN
                        v_hit := v_hosts[1];
                    END IF;
                END IF;
            END IF;

            CONTINUE WHEN v_hit IS NULL;

            v_matches := v_matches || jsonb_build_array(jsonb_build_object('rule', v_rule, 'hit', v_hit));
            IF COALESCE((v_rule -> 'a' ->> 'block')::boolean, false) THEN
                v_block := v_rule;
                EXIT;
            END IF;
        END LOOP;

        IF jsonb_array_length(v_matches) = 0 THEN
            EXIT evaluation;
        END IF;

        IF v_block IS NOT NULL THEN
            -- The row must pass messages_insert_member before anything persists for it.
            IF v_client THEN
                IF v_author IS NULL OR v_author IS DISTINCT FROM public.get_current_profile_id() THEN
                    RETURN true;
                END IF;
                IF p_op = 'INSERT' AND NOT (
                       p_msg.channel_id IS NOT NULL
                       AND v_channel_id IN (SELECT public.current_user_viewable_channel_ids())
                       AND public.has_permission(v_author, v_server_id,
                               public.channel_send_permission(p_msg.thread_id, v_author),
                               v_channel_id)) THEN
                    RETURN true;
                END IF;
            END IF;

            IF public.automod_singular_request() THEN
                RAISE EXCEPTION 'AUTOMOD_BLOCKED:%', v_block ->> 'type'
                    USING ERRCODE = 'P0001',
                          DETAIL = jsonb_build_object('rule_type', v_block ->> 'type',
                                                      'rule_name', v_block ->> 'name',
                                                      'message', v_block -> 'a' ->> 'block_message')::text,
                          HINT = COALESCE(v_block -> 'a' ->> 'block_message',
                                          'This message was blocked by the server''s AutoMod.');
            END IF;
        END IF;

        FOR m IN SELECT x FROM jsonb_array_elements(v_matches) x LOOP
            PERFORM public.automod_record_match(
                v_server_id, v_channel_id, v_author, p_msg.bot_id,
                CASE WHEN v_block IS NULL OR p_op = 'UPDATE' THEN p_msg.id END,
                v_event_type, m -> 'rule', m ->> 'hit',
                v_block IS NOT NULL AND (m -> 'rule' ->> 'id') = (v_block ->> 'id'),
                v_content, v_alert_channel, v_relayed, v_relayed_name);
        END LOOP;

        IF v_block IS NOT NULL THEN
            RETURN false;
        END IF;
    END evaluation;

    IF p_op = 'INSERT' AND (v_track_antispam OR v_track_server) THEN
        INSERT INTO public.automod_recent_activity (user_id, kind, server_id, channel_id, fp, mentions)
        VALUES (v_counted, 'message', v_server_id, v_channel_id, v_fp, COALESCE(v_mentions, 0));
    END IF;
    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.automod_check_message(public.messages, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.automod_check_message(public.messages, text, text) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Federation of thread changes
-- ---------------------------------------------------------------------------

-- As 20261110900004_history_import_quiet.sql, plus:
--   - applied_tags and pinned changes federate, except the removal of a deleted tag;
--   - a change of the close's cause federates (threads.auto_archived, 20261203100002: a person
--     closing a thread the idle sweep had closed);
--   - the host of a federated server federates every thread of it and every change to one, also
--     a thread opened by a member of another instance or by nobody (created_by NULL: a bot, a
--     webhook, a bridge), signed by the server's Group; it relays a thread opened on a copy to
--     the other copies ('relay') when the thread is stored and when its ChatThread claims a stub;
--   - on a copy a write with no caller queues nothing: the host's state arriving
--     (federation-backend ThreadActivityHandler) is not sent back. A caller's own statement
--     names the caller ('actor'), whose instance signs the Update for the host to judge. A
--     nested write (a reply reopening the thread) and the close of an idle thread, which
--     auto_archive_threads runs for whoever calls it, name nobody and leave only for a thread
--     opened here.
CREATE OR REPLACE FUNCTION public.trigger_queue_thread_federation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_server_id uuid;
    v_server_is_local boolean;
    v_federation_enabled boolean;
    v_creator_is_local boolean;
    v_claimed boolean := false;
    v_actor uuid;
BEGIN
    IF public.is_history_import() THEN
        IF TG_OP = 'INSERT' THEN
            NEW.federation_status := 'skipped';
        END IF;
        RETURN NEW;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        IF NEW.federation_status = 'stub' AND OLD.federation_status IS DISTINCT FROM 'stub' THEN
            NEW.federation_status := OLD.federation_status;
        END IF;
        IF NEW.federation_status = 'stub' THEN
            RETURN NEW;
        END IF;
        v_claimed := OLD.federation_status IS NOT DISTINCT FROM 'stub';

        IF NOT v_claimed
           AND OLD.name IS NOT DISTINCT FROM NEW.name
           AND OLD.archived IS NOT DISTINCT FROM NEW.archived
           AND OLD.locked IS NOT DISTINCT FROM NEW.locked
           AND OLD.pinned IS NOT DISTINCT FROM NEW.pinned
           AND OLD.auto_archived IS NOT DISTINCT FROM NEW.auto_archived
           AND (OLD.applied_tags IS NOT DISTINCT FROM NEW.applied_tags
                OR current_setting('harmony.forum_tag_cascade', true) = 'on') THEN
            RETURN NEW;
        END IF;
    END IF;

    SELECT c.server_id, s.is_local_server, s.federation_enabled
      INTO v_server_id, v_server_is_local, v_federation_enabled
      FROM public.channels c JOIN public.servers s ON c.server_id = s.id
     WHERE c.id = NEW.channel_id;
    SELECT is_local INTO v_creator_is_local FROM public.profiles WHERE id = NEW.created_by;

    IF TG_OP = 'INSERT' THEN
        -- Threads with ap_id already set came from federation (stub or ChatThread).
        IF NEW.ap_id IS NOT NULL THEN
            NEW.federation_status := CASE WHEN NEW.federation_status = 'stub' THEN 'stub' ELSE 'synced' END;
            IF NEW.federation_status = 'synced' AND v_server_is_local IS TRUE
               AND v_creator_is_local IS NOT TRUE THEN
                PERFORM public.queue_federation_job(
                    'federate-thread',
                    jsonb_build_object(
                        'type', 'create', 'relay', true, 'thread_id', NEW.id, 'channel_id', NEW.channel_id,
                        'server_id', v_server_id, 'server_is_local', true,
                        'created_by', NEW.created_by, 'created_at', NEW.created_at
                    ), 5, 5, 900
                );
            END IF;
            RETURN NEW;
        END IF;

        IF v_creator_is_local IS NOT TRUE
           AND NOT (NEW.created_by IS NULL AND v_server_is_local IS TRUE AND v_federation_enabled IS TRUE) THEN
            NEW.federation_status := 'skipped';
            RETURN NEW;
        END IF;

        NEW.federation_status := 'queued';
        PERFORM public.queue_federation_job(
            'federate-thread',
            jsonb_build_object(
                'type', 'create', 'thread_id', NEW.id, 'channel_id', NEW.channel_id,
                'server_id', v_server_id, 'server_is_local', COALESCE(v_server_is_local, true),
                'created_by', NEW.created_by, 'created_at', NEW.created_at
            ), 5, 5, 900
        );
    ELSIF TG_OP = 'UPDATE' THEN
        IF v_server_is_local IS TRUE THEN
            IF v_federation_enabled IS NOT TRUE THEN
                RETURN NEW;
            END IF;
            IF v_claimed THEN
                IF v_creator_is_local IS NOT TRUE THEN
                    PERFORM public.queue_federation_job(
                        'federate-thread',
                        jsonb_build_object(
                            'type', 'create', 'relay', true, 'thread_id', NEW.id, 'channel_id', NEW.channel_id,
                            'server_id', v_server_id, 'server_is_local', true,
                            'created_by', NEW.created_by, 'created_at', NEW.created_at
                        ), 5, 5, 900
                    );
                END IF;
                RETURN NEW;
            END IF;
        ELSE
            IF v_claimed THEN
                RETURN NEW;
            END IF;
            v_actor := public.get_current_profile_id();
            IF v_actor IS NULL THEN
                RETURN NEW;
            END IF;
            IF pg_trigger_depth() > 1
               OR (NEW.archived IS TRUE AND OLD.archived IS NOT TRUE
                   AND OLD.locked IS NOT TRUE AND NEW.locked IS NOT TRUE
                   AND OLD.name IS NOT DISTINCT FROM NEW.name
                   AND OLD.pinned IS NOT DISTINCT FROM NEW.pinned
                   AND OLD.applied_tags IS NOT DISTINCT FROM NEW.applied_tags
                   AND OLD.last_message_at < now() - make_interval(mins => COALESCE(OLD.auto_archive_duration, 1440))) THEN
                v_actor := NULL;
            END IF;
            IF v_actor IS NULL AND v_creator_is_local IS NOT TRUE THEN
                RETURN NEW;
            END IF;
        END IF;

        IF NEW.federation_status = 'local' OR NEW.federation_status IS NULL THEN
            NEW.federation_status := 'queued';
        END IF;

        PERFORM public.queue_federation_job(
            'federate-thread',
            jsonb_build_object(
                'type', 'update', 'thread_id', NEW.id, 'channel_id', NEW.channel_id,
                'server_id', v_server_id, 'server_is_local', COALESCE(v_server_is_local, true),
                'created_by', NEW.created_by, 'actor', v_actor
            ), 5, 5, 900
        );
    END IF;

    RETURN NEW;
EXCEPTION
    WHEN undefined_table THEN RETURN NEW;
    WHEN OTHERS THEN
        RAISE WARNING 'trigger_queue_thread_federation error: %', SQLERRM;
        RETURN NEW;
END;
$$;

-- Copies hear of a forum's settings and tags through the channel's update.
CREATE OR REPLACE FUNCTION public.forum_changed(p_channel_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_server uuid;
    v_federated boolean;
BEGIN
    SELECT c.server_id, s.is_local_server AND s.federation_enabled IS TRUE
      INTO v_server, v_federated
      FROM public.channels c JOIN public.servers s ON s.id = c.server_id
     WHERE c.id = p_channel_id;
    IF v_server IS NULL THEN
        RETURN;
    END IF;
    IF v_federated THEN
        PERFORM public.queue_federation_job(
            'federate-channel-crud',
            jsonb_build_object('type', 'update', 'channel_id', p_channel_id, 'server_id', v_server),
            5, 5, 900);
    END IF;
    BEGIN
        PERFORM realtime.send(
            jsonb_build_object('type', 'forum:update', 'new', jsonb_build_object('channel_id', p_channel_id)),
            'server_event',
            'server-structure:' || v_server::text,
            true);
    EXCEPTION WHEN OTHERS THEN
        NULL;
    END;
END;
$$;

REVOKE ALL ON FUNCTION public.forum_changed(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.forum_changed(uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- Posts
-- ---------------------------------------------------------------------------

-- Tags p_tag_ids for a post of p_channel_id by p_caller, replacing p_old: of this forum, at most
-- 5, no repeats; a moderated tag added or removed needs MANAGE_THREADS; a forum that requires
-- tags and has any requires one.
CREATE OR REPLACE FUNCTION public.forum_post_tags_checked(
    p_channel_id uuid, p_caller uuid, p_server_id uuid, p_tag_ids uuid[], p_old uuid[])
RETURNS uuid[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tags uuid[];
    v_require boolean;
BEGIN
    SELECT COALESCE(array_agg(a.id ORDER BY a.first), '{}') INTO v_tags
      FROM (SELECT x.id, min(x.ord) AS first
              FROM unnest(COALESCE(p_tag_ids, '{}')) WITH ORDINALITY AS x(id, ord)
             WHERE x.id IS NOT NULL
             GROUP BY x.id) a;

    IF cardinality(v_tags) > 5 THEN
        RAISE EXCEPTION 'FORUM_TAG_LIMIT' USING ERRCODE = '22023', HINT = 'A post has at most 5 tags.';
    END IF;
    IF EXISTS (SELECT 1 FROM unnest(v_tags) t(id)
                WHERE NOT EXISTS (SELECT 1 FROM public.forum_tags ft
                                   WHERE ft.id = t.id AND ft.channel_id = p_channel_id)) THEN
        RAISE EXCEPTION 'FORUM_TAG_UNKNOWN' USING ERRCODE = '22023', HINT = 'A tag is not a tag of this forum.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.forum_tags ft
                WHERE ft.channel_id = p_channel_id AND ft.moderated
                  AND ((ft.id = ANY (v_tags)) IS DISTINCT FROM (ft.id = ANY (COALESCE(p_old, '{}')))))
       AND NOT public.has_permission(p_caller, p_server_id, 'MANAGE_THREADS', p_channel_id) THEN
        RAISE EXCEPTION 'FORUM_TAG_MODERATED' USING ERRCODE = '42501',
            HINT = 'Only members who can manage threads apply or remove this tag.';
    END IF;

    SELECT fs.require_tag INTO v_require FROM public.forum_settings fs WHERE fs.channel_id = p_channel_id;
    IF v_require IS TRUE AND cardinality(v_tags) = 0
       AND EXISTS (SELECT 1 FROM public.forum_tags ft WHERE ft.channel_id = p_channel_id) THEN
        RAISE EXCEPTION 'FORUM_TAG_REQUIRED' USING ERRCODE = '22023', HINT = 'This forum requires a tag.';
    END IF;
    RETURN v_tags;
END;
$$;

REVOKE ALL ON FUNCTION public.forum_post_tags_checked(uuid, uuid, uuid, uuid[], uuid[]) FROM PUBLIC, anon, authenticated;

-- The notice and thread of a new post; only within create_forum_post.
CREATE OR REPLACE FUNCTION public.forum_post_open(p_channel_id uuid, p_title text, p_tag_ids uuid[])
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller uuid := public.get_current_profile_id();
    v_server_id uuid;
    v_type smallint;
    v_title text := btrim(coalesce(p_title, ''));
    v_tags uuid[];
    v_thread_id uuid := gen_random_uuid();
    v_notice_id uuid;
BEGIN
    IF COALESCE(current_setting('harmony.forum_post_open', true), '') <> 'on' THEN
        RAISE EXCEPTION 'a forum post opens through create_forum_post' USING ERRCODE = '42501';
    END IF;
    IF v_caller IS NULL THEN
        RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
    END IF;

    SELECT c.server_id, c.type INTO v_server_id, v_type
      FROM public.channels c
     WHERE c.id = p_channel_id;

    -- A channel the caller cannot view reads as absent.
    IF v_server_id IS NULL OR NOT public.can_view_channel(v_caller, p_channel_id) THEN
        RAISE EXCEPTION 'Channel not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_type IS DISTINCT FROM 15 THEN
        RAISE EXCEPTION 'Channel is not a forum' USING ERRCODE = '22023';
    END IF;
    IF NOT public.has_permission(v_caller, v_server_id, 'SEND_MESSAGES', p_channel_id) THEN
        RAISE EXCEPTION 'Unauthorized: SEND_MESSAGES required' USING ERRCODE = '42501';
    END IF;
    PERFORM public.refuse_timed_out_caller(v_server_id);

    IF char_length(v_title) NOT BETWEEN 1 AND 100 THEN
        RAISE EXCEPTION 'Post title must be 1 to 100 characters' USING ERRCODE = '22023';
    END IF;
    v_tags := public.forum_post_tags_checked(p_channel_id, v_caller, v_server_id, p_tag_ids, '{}');

    INSERT INTO public.messages (channel_id, content, is_system, metadata)
    VALUES (p_channel_id,
            '[{"type": "text", "text": "started a thread"}]'::jsonb, true,
            jsonb_build_object('type', 'thread_created', 'actor_id', v_caller, 'thread_id', v_thread_id,
                               'thread_name', v_title, 'standalone', true))
    RETURNING id INTO v_notice_id;

    INSERT INTO public.threads (id, channel_id, parent_message_id, name, created_by, applied_tags)
    VALUES (v_thread_id, p_channel_id, v_notice_id, v_title, v_caller, v_tags);

    INSERT INTO public.thread_members (thread_id, user_id)
    VALUES (v_thread_id, v_caller)
    ON CONFLICT (thread_id, user_id) DO NOTHING;

    UPDATE public.threads SET member_count = 1 WHERE id = v_thread_id;

    RETURN v_thread_id;
END;
$$;

REVOKE ALL ON FUNCTION public.forum_post_open(uuid, text, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.forum_post_open(uuid, text, uuid[]) TO authenticated, service_role;

-- p_message: content, encrypted, encryption_metadata, megolm_session_id, megolm_message_index,
-- metadata and media_paths of the starter, as a client inserts a thread message.
-- AutoMod judges the starter with the post's title (automod_message_guard). A blocked post is
-- rolled back and leaves the event, alert and timeout of a blocked channel message; the result
-- is then {thread_id: null, message: null, blocked: <get_automod_block_notice>}.
CREATE OR REPLACE FUNCTION public.create_forum_post(
    p_channel_id uuid, p_title text, p_tag_ids uuid[] DEFAULT '{}', p_message jsonb DEFAULT '{}')
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_thread uuid;
    v_row jsonb;
    v_noted text;
BEGIN
    IF jsonb_typeof(COALESCE(p_message, '{}'::jsonb)) <> 'object' THEN
        RAISE EXCEPTION 'p_message must be an object' USING ERRCODE = '22023';
    END IF;

    PERFORM set_config('harmony.automod_noted', '[]', true);
    BEGIN
        PERFORM set_config('harmony.forum_post_open', 'on', true);
        v_thread := public.forum_post_open(p_channel_id, p_title, p_tag_ids);
        PERFORM set_config('harmony.forum_post_open', '', true);

        PERFORM set_config('harmony.forum_starter', v_thread::text, true);
        INSERT INTO public.messages AS m
               (channel_id, thread_id, user_id, content, encrypted, encryption_metadata,
                megolm_session_id, megolm_message_index, metadata, media_paths)
        SELECT p_channel_id, v_thread, public.get_current_profile_id(), r.content, COALESCE(r.encrypted, false),
               r.encryption_metadata, r.megolm_session_id, r.megolm_message_index,
               COALESCE(r.metadata, '{}'::jsonb), r.media_paths
          FROM jsonb_populate_record(NULL::public.messages, p_message) r
        RETURNING to_jsonb(m.*) INTO v_row;
        PERFORM set_config('harmony.forum_starter', '', true);

        -- AutoMod drops a blocked row; the post goes with it. SQLSTATE HF001 is this block's own.
        IF v_row IS NULL THEN
            v_noted := current_setting('harmony.automod_noted', true);
            RAISE EXCEPTION 'forum post blocked' USING ERRCODE = 'HF001';
        END IF;
    EXCEPTION WHEN SQLSTATE 'HF001' THEN
        PERFORM public.forum_post_blocked(v_noted::jsonb);
        RETURN jsonb_build_object('thread_id', NULL, 'message', NULL,
                                  'blocked', COALESCE(public.get_automod_block_notice(p_channel_id), '{}'::jsonb));
    END;
    PERFORM set_config('harmony.automod_noted', '', true);

    RETURN jsonb_build_object('thread_id', v_thread, 'message', v_row);
END;
$$;

REVOKE ALL ON FUNCTION public.create_forum_post(uuid, text, uuid[], jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_forum_post(uuid, text, uuid[], jsonb) TO authenticated, service_role;

-- The record of a blocked post, after the post is rolled back: makes the automod_record_match
-- calls noted in harmony.automod_noted (20261212100002_forum_post_automod.sql) again. Only
-- within create_forum_post and execute_channel_webhook, which set harmony.automod_noted. A
-- caller with a profile records matches of its own messages only.
CREATE OR REPLACE FUNCTION public.forum_post_blocked(p_noted jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller uuid := public.get_current_profile_id();
    n jsonb;
BEGIN
    IF COALESCE(current_setting('harmony.automod_noted', true), '') = '' THEN
        RAISE EXCEPTION 'forum_post_blocked follows a noted judgment' USING ERRCODE = '42501';
    END IF;
    PERFORM set_config('harmony.automod_noted', '', true);

    FOR n IN SELECT x FROM jsonb_array_elements(COALESCE(p_noted, '[]'::jsonb)) x LOOP
        IF v_caller IS NOT NULL AND (n ->> 'user_id')::uuid IS DISTINCT FROM v_caller THEN
            RAISE EXCEPTION 'forum_post_blocked records the caller''s own matches' USING ERRCODE = '42501';
        END IF;
        PERFORM public.automod_record_match(
            (n ->> 'server_id')::uuid, (n ->> 'channel_id')::uuid, (n ->> 'user_id')::uuid,
            (n ->> 'bot_id')::uuid, (n ->> 'message_id')::uuid, n ->> 'event_type', n -> 'rule',
            n ->> 'hit', (n ->> 'blocked')::boolean, n -> 'content', (n ->> 'alert_channel')::uuid,
            n ->> 'author_key', n ->> 'author_name');
    END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.forum_post_blocked(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.forum_post_blocked(jsonb) TO authenticated, service_role;

-- AutoMod on a thread's name, a new one and a rename, judged as an edit of a text message by its
-- writer in the thread's channel (automod_check_message), with a blocked edit's event, alert and
-- timeout. The writer is the client, for a new thread also through a definer function it calls,
-- or, for a service_role write, the profile the x-harmony-actor request header names:
-- federation-backend names the remote actor of a thread write on a server hosted here
-- (ThreadActivityHandler), the title a remote post takes from its ChatThread included. A
-- service_role write naming no actor is not judged. A blocked rename keeps
-- the old name and the row's other changes apply: the UPDATE returns its row under any Accept, so
-- PostgREST rolls no record back (harmony.automod_noted, 20261212100002_forum_post_automod.sql). A
-- blocked new name refuses the thread with AUTOMOD_BLOCKED, as a blocked message read back as one
-- object; its record goes with the refused write. Sorts after the name's sanitizing and ahead of
-- trigger_federate_thread, which then sees no rename. A bot's new title is
-- trg_moderate_bot_thread_title's; a new forum post's title is judged with its starter
-- (automod_message_guard).
CREATE OR REPLACE FUNCTION public.automod_thread_name_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_judged public.messages;
    v_passed boolean;
    v_writer uuid;
    v_invoker text := current_user::text;
    v_header text;
    v_outer text := current_setting('harmony.automod_noted', true);
    v_noted jsonb;
    v_rule jsonb;
BEGIN
    -- Imported history is not moderated; read inline, as automod_message_guard reads it.
    IF current_setting('harmony.history_import', true) = 'true' THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.name IS NOT DISTINCT FROM OLD.name THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'INSERT' AND COALESCE(current_setting('harmony.automod_thread_bot', true), '') <> '' THEN
        RETURN NEW;
    END IF;
    IF current_user = 'authenticated' THEN
        v_writer := public.get_current_profile_id();
    ELSIF current_user = 'service_role' THEN
        BEGIN
            v_header := NULLIF(current_setting('request.headers', true), '')::jsonb ->> 'x-harmony-actor';
        EXCEPTION WHEN invalid_text_representation THEN
            v_header := NULL;
        END;
        IF v_header ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            v_writer := v_header::uuid;
        END IF;
    ELSIF TG_OP = 'INSERT' THEN
        v_writer := public.get_current_profile_id();
        v_invoker := 'authenticated';
    END IF;
    IF v_writer IS NULL THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'INSERT' AND EXISTS (SELECT 1 FROM public.channels c WHERE c.id = NEW.channel_id AND c.type = 15) THEN
        RETURN NEW;
    END IF;
    v_judged.channel_id := NEW.channel_id;
    v_judged.user_id := v_writer;
    v_judged.content := jsonb_build_array(jsonb_build_object('type', 'text', 'text', NEW.name));
    v_judged.encrypted := false;
    PERFORM set_config('harmony.automod_noted', '[]', true);
    v_passed := public.automod_check_message(v_judged, 'UPDATE', v_invoker);
    v_noted := current_setting('harmony.automod_noted', true)::jsonb;
    PERFORM set_config('harmony.automod_noted', COALESCE(v_outer, ''), true);
    IF v_passed THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' THEN
        NEW.name := OLD.name;
        RETURN NEW;
    END IF;
    SELECT x -> 'rule' INTO v_rule
      FROM jsonb_array_elements(v_noted) x
     WHERE (x ->> 'blocked')::boolean
     LIMIT 1;
    RAISE EXCEPTION 'AUTOMOD_BLOCKED:%', v_rule ->> 'type'
        USING ERRCODE = 'P0001',
              DETAIL = jsonb_build_object('rule_type', v_rule ->> 'type',
                                          'rule_name', v_rule ->> 'name',
                                          'message', v_rule -> 'a' ->> 'block_message')::text,
              HINT = COALESCE(v_rule -> 'a' ->> 'block_message',
                              'This thread name was blocked by the server''s AutoMod.');
END;
$$;

REVOKE ALL ON FUNCTION public.automod_thread_name_guard() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER trg_moderate_thread_name
    BEFORE INSERT OR UPDATE OF name ON public.threads
    FOR EACH ROW EXECUTE FUNCTION public.automod_thread_name_guard();

-- The post's author while it is unlocked, or MANAGE_THREADS.
CREATE OR REPLACE FUNCTION public.set_forum_post_tags(p_thread_id uuid, p_tag_ids uuid[])
RETURNS uuid[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller uuid := public.get_current_profile_id();
    v_thread public.threads%ROWTYPE;
    v_server_id uuid;
    v_type smallint;
    v_moderator boolean;
    v_tags uuid[];
BEGIN
    IF v_caller IS NULL THEN
        RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_thread FROM public.threads WHERE id = p_thread_id FOR UPDATE;
    SELECT c.server_id, c.type INTO v_server_id, v_type FROM public.channels c WHERE c.id = v_thread.channel_id;
    IF v_thread.id IS NULL OR NOT public.can_view_channel(v_caller, v_thread.channel_id) THEN
        RAISE EXCEPTION 'Thread not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_type IS DISTINCT FROM 15 THEN
        RAISE EXCEPTION 'Thread is not a forum post' USING ERRCODE = '22023';
    END IF;

    v_moderator := public.has_permission(v_caller, v_server_id, 'MANAGE_THREADS', v_thread.channel_id);
    IF NOT v_moderator AND (v_thread.created_by IS DISTINCT FROM v_caller OR v_thread.locked IS TRUE) THEN
        RAISE EXCEPTION 'Unauthorized: MANAGE_THREADS required' USING ERRCODE = '42501';
    END IF;
    PERFORM public.refuse_timed_out_caller(v_server_id);

    v_tags := public.forum_post_tags_checked(v_thread.channel_id, v_caller, v_server_id, p_tag_ids,
                                             v_thread.applied_tags);
    UPDATE public.threads SET applied_tags = v_tags WHERE id = p_thread_id
    RETURNING applied_tags INTO v_tags;
    RETURN v_tags;
END;
$$;

REVOKE ALL ON FUNCTION public.set_forum_post_tags(uuid, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_forum_post_tags(uuid, uuid[]) TO authenticated, service_role;

-- MANAGE_THREADS. Pinning a post unpins the forum's other one.
CREATE OR REPLACE FUNCTION public.set_forum_post_pinned(p_thread_id uuid, p_pinned boolean)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller uuid := public.get_current_profile_id();
    v_channel uuid;
    v_server_id uuid;
    v_type smallint;
BEGIN
    IF v_caller IS NULL THEN
        RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
    END IF;
    SELECT t.channel_id, c.server_id, c.type INTO v_channel, v_server_id, v_type
      FROM public.threads t JOIN public.channels c ON c.id = t.channel_id
     WHERE t.id = p_thread_id;
    IF v_channel IS NULL OR NOT public.can_view_channel(v_caller, v_channel) THEN
        RAISE EXCEPTION 'Thread not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_type IS DISTINCT FROM 15 THEN
        RAISE EXCEPTION 'Thread is not a forum post' USING ERRCODE = '22023';
    END IF;
    IF NOT public.has_permission(v_caller, v_server_id, 'MANAGE_THREADS', v_channel) THEN
        RAISE EXCEPTION 'Unauthorized: MANAGE_THREADS required' USING ERRCODE = '42501';
    END IF;

    IF p_pinned IS TRUE THEN
        UPDATE public.threads SET pinned = false
         WHERE channel_id = v_channel AND pinned AND id <> p_thread_id;
    END IF;
    UPDATE public.threads SET pinned = COALESCE(p_pinned, false) WHERE id = p_thread_id;
    RETURN COALESCE(p_pinned, false);
END;
$$;

REVOKE ALL ON FUNCTION public.set_forum_post_pinned(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_forum_post_pinned(uuid, boolean) TO authenticated, service_role;

-- One page of a forum's posts. Open posts (p_archived false) put the pinned post first on the
-- first page; later pages continue from (p_before_at, p_before_id) of the last row's sort_at and
-- id. 'activity' sorts by the latest message, 'creation' by the post's creation. Tags match any.
-- p_query matches the title, and the starter's text when it is not encrypted.
-- 20261203100002 returns two more columns; CREATE OR REPLACE cannot drop an output column.
DROP FUNCTION IF EXISTS public.list_forum_posts(uuid, text, uuid[], text, boolean, integer, timestamptz, uuid);
CREATE OR REPLACE FUNCTION public.list_forum_posts(
    p_channel_id uuid,
    p_sort text DEFAULT 'activity',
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
    reacted boolean)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
    WITH me AS (SELECT public.get_current_profile_id() AS id),
    q AS (SELECT NULLIF(lower(btrim(COALESCE(p_query, ''))), '') AS text),
    fs AS (SELECT s.default_reaction_emoji, s.default_reaction_emoji_id
             FROM public.forum_settings s WHERE s.channel_id = p_channel_id),
    posts AS (
        SELECT t.*,
               CASE WHEN p_sort = 'creation' THEN t.created_at
                    ELSE COALESCE(t.last_message_at, t.created_at) END AS sort_key
          FROM public.threads t
         WHERE t.channel_id = p_channel_id
           AND COALESCE(t.archived, false) = COALESCE(p_archived, false)
           AND (p_tag_ids IS NULL OR cardinality(p_tag_ids) = 0 OR t.applied_tags && p_tag_ids)
    )
    SELECT p.id, p.channel_id, p.name, p.created_by, p.created_at, COALESCE(p.archived, false),
           COALESCE(p.locked, false), p.pinned, p.applied_tags, COALESCE(p.message_count, 0),
           COALESCE(p.member_count, 0), p.last_message_at, p.sort_key,
           EXISTS (SELECT 1 FROM public.thread_members tm, me
                    WHERE tm.thread_id = p.id AND tm.user_id = me.id),
           CASE WHEN s.id IS NULL THEN NULL ELSE jsonb_build_object(
               'id', s.id, 'user_id', s.user_id, 'bot_id', s.bot_id, 'content', s.content,
               'encrypted', s.encrypted, 'encryption_metadata', s.encryption_metadata,
               'megolm_session_id', s.megolm_session_id, 'megolm_message_index', s.megolm_message_index,
               'metadata', s.metadata, 'is_deleted', s.is_deleted, 'created_at', s.created_at) END,
           COALESCE(r.n, 0)::integer,
           COALESCE(r.mine, false)
      FROM posts p
      CROSS JOIN q
      LEFT JOIN LATERAL (
          SELECT m.* FROM public.messages m
           WHERE m.thread_id = p.id AND m.is_system IS NOT TRUE
           ORDER BY m.created_at, m.id
           LIMIT 1) s ON true
      LEFT JOIN LATERAL (
          SELECT count(*) AS n, bool_or(x.user_id = (SELECT me.id FROM me)) AS mine
            FROM public.reactions x, fs
           WHERE s.id IS NOT NULL AND x.message_id = s.id
             AND ((fs.default_reaction_emoji_id IS NOT NULL AND x.emoji_id = fs.default_reaction_emoji_id)
                  OR (fs.default_reaction_emoji IS NOT NULL AND x.emoji_id IS NULL
                      AND x.custom_emoji_content = fs.default_reaction_emoji))) r ON true
     WHERE (q.text IS NULL
            OR strpos(lower(p.name), q.text) > 0
            OR (s.id IS NOT NULL AND s.encrypted IS NOT TRUE
                AND strpos(lower(jsonb_path_query_array(s.content, '$[*] ? (@.type == "text").text')::text),
                           q.text) > 0))
       AND (p_before_at IS NULL
            OR (NOT (p.pinned AND NOT COALESCE(p_archived, false))
                AND (p.sort_key, p.id) < (p_before_at, COALESCE(p_before_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid))))
     ORDER BY (p.pinned AND NOT COALESCE(p_archived, false)) DESC, p.sort_key DESC, p.id DESC
     LIMIT LEAST(GREATEST(COALESCE(p_limit, 30), 1), 100)
$$;

REVOKE ALL ON FUNCTION public.list_forum_posts(uuid, text, uuid[], text, boolean, integer, timestamptz, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_forum_posts(uuid, text, uuid[], text, boolean, integer, timestamptz, uuid) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Forum settings and tags
-- ---------------------------------------------------------------------------

-- Server of p_channel_id when it is a forum of a server hosted here whose caller owns it or
-- holds MANAGE_CHANNELS in the forum.
CREATE OR REPLACE FUNCTION public.forum_manager_server(p_channel_id uuid)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller uuid := public.get_current_profile_id();
    v_server uuid;
    v_type smallint;
    v_local boolean;
    v_owner uuid;
BEGIN
    IF v_caller IS NULL THEN
        RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
    END IF;
    SELECT c.server_id, c.type, s.is_local_server, s.owner INTO v_server, v_type, v_local, v_owner
      FROM public.channels c JOIN public.servers s ON s.id = c.server_id
     WHERE c.id = p_channel_id;
    IF v_server IS NULL OR NOT public.can_view_channel(v_caller, p_channel_id) THEN
        RAISE EXCEPTION 'Channel not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_type IS DISTINCT FROM 15 THEN
        RAISE EXCEPTION 'Channel is not a forum' USING ERRCODE = '22023';
    END IF;
    IF v_local IS NOT TRUE
       OR NOT (v_owner = v_caller OR public.has_permission(v_caller, v_server, 'MANAGE_CHANNELS', p_channel_id)) THEN
        RAISE EXCEPTION 'Unauthorized: MANAGE_CHANNELS required' USING ERRCODE = '42501';
    END IF;
    RETURN v_server;
END;
$$;

REVOKE ALL ON FUNCTION public.forum_manager_server(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.update_forum_settings(
    p_channel_id uuid,
    p_default_sort text,
    p_default_layout text,
    p_require_tag boolean,
    p_default_reaction_emoji text DEFAULT NULL,
    p_default_reaction_emoji_id uuid DEFAULT NULL)
RETURNS public.forum_settings
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_server uuid := public.forum_manager_server(p_channel_id);
    v_emoji text := NULLIF(btrim(COALESCE(p_default_reaction_emoji, '')), '');
    v_row public.forum_settings%ROWTYPE;
BEGIN
    IF p_default_reaction_emoji_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.emojis e
         WHERE e.id = p_default_reaction_emoji_id AND e.server_id = v_server AND e.deleted_at IS NULL) THEN
        RAISE EXCEPTION 'FORUM_EMOJI_UNKNOWN' USING ERRCODE = '22023',
            HINT = 'The emoji is not an emoji of this server.';
    END IF;
    IF p_default_reaction_emoji_id IS NOT NULL THEN
        v_emoji := NULL;
    END IF;

    INSERT INTO public.forum_settings AS fs
           (channel_id, default_sort, default_layout, require_tag,
            default_reaction_emoji, default_reaction_emoji_id, updated_at)
    VALUES (p_channel_id, COALESCE(p_default_sort, 'activity'), COALESCE(p_default_layout, 'list'),
            COALESCE(p_require_tag, false), v_emoji, p_default_reaction_emoji_id, now())
    ON CONFLICT (channel_id) DO UPDATE
       SET default_sort = EXCLUDED.default_sort,
           default_layout = EXCLUDED.default_layout,
           require_tag = EXCLUDED.require_tag,
           default_reaction_emoji = EXCLUDED.default_reaction_emoji,
           default_reaction_emoji_id = EXCLUDED.default_reaction_emoji_id,
           updated_at = now()
    RETURNING * INTO v_row;

    PERFORM public.forum_changed(p_channel_id);
    RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION public.update_forum_settings(uuid, text, text, boolean, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_forum_settings(uuid, text, text, boolean, text, uuid) TO authenticated, service_role;

-- p_tags: tags in order, [{id?, name, emoji?, emoji_id?, moderated?}]. An item with the id of a
-- tag of this forum changes that tag; any other item adds one. p_removed: ids of the tags to
-- delete. A tag in neither keeps its fields and follows the listed ones, so a list read before
-- another writer added a tag leaves that tag. The lock is bot_save_forum_tag's: the limit of 20
-- and the distinct names hold across writers.
DROP FUNCTION IF EXISTS public.save_forum_tags(uuid, jsonb);
CREATE OR REPLACE FUNCTION public.save_forum_tags(p_channel_id uuid, p_tags jsonb, p_removed uuid[] DEFAULT '{}')
RETURNS SETOF public.forum_tags
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_server uuid := public.forum_manager_server(p_channel_id);
    v_item jsonb;
    v_pos integer := 0;
    v_id uuid;
    v_name text;
    v_emoji text;
    v_emoji_id uuid;
    v_keep uuid[] := '{}';
    v_listed uuid[] := '{}';
    v_names text[] := '{}';
BEGIN
    IF jsonb_typeof(COALESCE(p_tags, '[]'::jsonb)) <> 'array' THEN
        RAISE EXCEPTION 'p_tags must be an array' USING ERRCODE = '22023';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('forum_tags:' || p_channel_id::text));

    DELETE FROM public.forum_tags ft
     WHERE ft.channel_id = p_channel_id AND ft.id = ANY (COALESCE(p_removed, '{}'));

    -- Ids of this forum the list names.
    SELECT COALESCE(array_agg(ft.id), '{}') INTO v_keep
      FROM public.forum_tags ft
     WHERE ft.channel_id = p_channel_id
       AND ft.id IN (SELECT (e ->> 'id')::uuid
                       FROM jsonb_array_elements(COALESCE(p_tags, '[]'::jsonb)) e
                      WHERE (e ->> 'id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');

    -- Names of the tags the list leaves alone.
    SELECT COALESCE(array_agg(lower(ft.name)), '{}') INTO v_names
      FROM public.forum_tags ft
     WHERE ft.channel_id = p_channel_id AND NOT (ft.id = ANY (v_keep));

    IF jsonb_array_length(COALESCE(p_tags, '[]'::jsonb)) + cardinality(v_names) > 20 THEN
        RAISE EXCEPTION 'FORUM_TAGS_LIMIT' USING ERRCODE = '22023', HINT = 'A forum has at most 20 tags.';
    END IF;

    FOR v_item IN SELECT e FROM jsonb_array_elements(COALESCE(p_tags, '[]'::jsonb)) e LOOP
        IF jsonb_typeof(v_item) <> 'object' THEN
            RAISE EXCEPTION 'each tag is an object' USING ERRCODE = '22023';
        END IF;
        v_name := public.sanitize_profile_string(v_item ->> 'name', 20, false);
        IF COALESCE(v_name, '') = '' THEN
            RAISE EXCEPTION 'FORUM_TAG_NAME' USING ERRCODE = '22023', HINT = 'A tag name is 1 to 20 characters.';
        END IF;
        IF lower(v_name) = ANY (v_names) THEN
            RAISE EXCEPTION 'FORUM_TAG_DUPLICATE' USING ERRCODE = '22023', HINT = 'Two tags have the same name.';
        END IF;
        v_names := v_names || lower(v_name);

        v_emoji := NULLIF(btrim(COALESCE(v_item ->> 'emoji', '')), '');
        v_emoji_id := CASE WHEN (v_item ->> 'emoji_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                           THEN (v_item ->> 'emoji_id')::uuid END;
        IF v_emoji_id IS NOT NULL THEN
            IF NOT EXISTS (SELECT 1 FROM public.emojis e
                            WHERE e.id = v_emoji_id AND e.server_id = v_server AND e.deleted_at IS NULL) THEN
                RAISE EXCEPTION 'FORUM_EMOJI_UNKNOWN' USING ERRCODE = '22023',
                    HINT = 'The emoji is not an emoji of this server.';
            END IF;
            v_emoji := NULL;
        END IF;

        v_id := CASE WHEN (v_item ->> 'id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                       AND (v_item ->> 'id')::uuid = ANY (v_keep)
                     THEN (v_item ->> 'id')::uuid END;
        IF v_id IS NULL THEN
            INSERT INTO public.forum_tags (channel_id, name, emoji, emoji_id, moderated, position)
            VALUES (p_channel_id, v_name, v_emoji, v_emoji_id,
                    COALESCE((v_item ->> 'moderated')::boolean, false), v_pos)
            RETURNING id INTO v_id;
        ELSE
            UPDATE public.forum_tags
               SET name = v_name, emoji = v_emoji, emoji_id = v_emoji_id,
                   moderated = COALESCE((v_item ->> 'moderated')::boolean, false), position = v_pos
             WHERE id = v_id;
        END IF;
        v_listed := v_listed || v_id;
        v_pos := v_pos + 1;
    END LOOP;

    UPDATE public.forum_tags ft
       SET position = o.position
      FROM (SELECT x.id,
                   (v_pos - 1 + row_number() OVER (ORDER BY x.position, x.created_at, x.id))::integer AS position
              FROM public.forum_tags x
             WHERE x.channel_id = p_channel_id AND NOT (x.id = ANY (v_listed))) o
     WHERE ft.id = o.id AND ft.position IS DISTINCT FROM o.position;

    PERFORM public.forum_changed(p_channel_id);
    RETURN QUERY SELECT * FROM public.forum_tags WHERE channel_id = p_channel_id ORDER BY position, created_at;
END;
$$;

REVOKE ALL ON FUNCTION public.save_forum_tags(uuid, jsonb, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_forum_tags(uuid, jsonb, uuid[]) TO authenticated, service_role;

COMMIT;

-- ---------------------------------------------------------------------------
-- Policies
-- ---------------------------------------------------------------------------

-- CREATE, ALTER and DROP POLICY take ACCESS EXCLUSIVE, to COMMIT, on every table
-- supautils.policy_grants names for the role (auth.users, auth.sessions, realtime.messages,
-- storage.objects and others; supautils 2.6.0, supabase/postgres 15.8.1.060), whatever the
-- policy's own table. A request takes messages or threads before it broadcasts, so the policies
-- run in a transaction of their own, each only when absent or older than this file: a second run
-- takes none of those locks. A change to the messages and threads policies locks those tables
-- first, in a message insert's order, and retries rather than wait (below).
BEGIN;

SET LOCAL lock_timeout = '3s';

-- p_name on p_table exists and its USING or WITH CHECK contains p_mark.
CREATE OR REPLACE FUNCTION pg_temp.policy_holds(p_table regclass, p_name text, p_mark text)
RETURNS boolean LANGUAGE sql STABLE AS $f$
    SELECT EXISTS (SELECT 1 FROM pg_policy p
                    WHERE p.polrelid = p_table AND p.polname = p_name
                      AND concat(pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid))
                          LIKE '%' || p_mark || '%')
$f$;

-- ALTER POLICY p_name ON p_table p_rest when it exists, else CREATE POLICY with p_cmd before
-- p_rest. ALTER POLICY sets the roles, USING and WITH CHECK and keeps the command.
CREATE OR REPLACE FUNCTION pg_temp.policy_sql(p_table regclass, p_name text, p_cmd text, p_rest text)
RETURNS text LANGUAGE sql STABLE AS $f$
    SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = p_table AND p.polname = p_name)
                THEN format('ALTER POLICY %I ON %s %s', p_name, p_table, p_rest)
                ELSE format('CREATE POLICY %I ON %s %s %s', p_name, p_table, p_cmd, p_rest) END
$f$;

-- threads, update: the creator, or the owner or a MANAGE_THREADS holder of a server hosted here.
-- Delete: the owner or a MANAGE_THREADS holder of a server hosted here, or the creator while the
-- thread is unlocked and holds no one else's message, as Discord leaves a thread with others'
-- replies to Manage Threads. Before this file both named MANAGE_CHANNELS.
-- messages, insert: as 20261111500001_dm_blocks.sql, a top-level message needs SEND_MESSAGES, a
-- thread's message what harmony_private.thread_send_permission names; the policy's own clauses
-- hold the channel's view and the thread's channel. A top-level insert calls no function beyond
-- 1.9.9's.
DO $$
DECLARE
    v_moderator CONSTANT text := $p$EXISTS (SELECT 1 FROM public.servers s
                         WHERE s.id = (SELECT c.server_id FROM public.channels c WHERE c.id = threads.channel_id)
                           AND s.is_local_server
                           AND (s.owner = (SELECT public.get_current_profile_id())
                                OR public.has_permission((SELECT public.get_current_profile_id()), s.id,
                                                         'MANAGE_THREADS', threads.channel_id)))$p$;
    v_update CONSTANT text := format($p$(
        channel_id IN (SELECT public.current_user_viewable_channel_ids())
        AND (created_by = (SELECT public.get_current_profile_id())
             OR %s))$p$, v_moderator);
    v_delete CONSTANT text := format($p$(
        channel_id IN (SELECT public.current_user_viewable_channel_ids())
        AND ((created_by = (SELECT public.get_current_profile_id())
              AND locked IS NOT TRUE
              AND harmony_private.thread_holds_only(id, created_by))
             OR %s))$p$, v_moderator);
    v_insert CONSTANT text := $p$(
        user_id = (SELECT public.get_current_profile_id())
        AND (
            (channel_id IS NOT NULL
             AND conversation_id IS NULL
             AND channel_id IN (SELECT public.current_user_viewable_channel_ids())
             AND (thread_id IS NULL OR EXISTS (
                 SELECT 1 FROM public.threads t
                  WHERE t.id = messages.thread_id AND t.channel_id = messages.channel_id
             ))
             AND public.has_permission(
                 (SELECT public.get_current_profile_id()),
                 (SELECT c.server_id FROM public.channels c WHERE c.id = messages.channel_id),
                 CASE WHEN thread_id IS NULL THEN 'SEND_MESSAGES'
                      ELSE harmony_private.thread_send_permission(thread_id, (SELECT public.get_current_profile_id())) END,
                 channel_id))
            OR (conversation_id IS NOT NULL
                AND channel_id IS NULL
                AND thread_id IS NULL
                AND EXISTS (
                    SELECT 1 FROM public.conversation_participants cp
                     WHERE cp.conversation_id = messages.conversation_id
                       AND cp.user_id = (SELECT public.get_current_profile_id())
                       AND cp.left_at IS NULL
                ))
        )
    )$p$;
    v_tries integer := 0;
BEGIN
    IF NOT (pg_temp.policy_holds('public.threads', 'threads_update_authorized', 'MANAGE_THREADS')
            AND pg_temp.policy_holds('public.threads', 'threads_delete_authorized', 'thread_holds_only')
            AND pg_temp.policy_holds('public.messages', 'messages_insert_member', 'thread_send_permission')) THEN
        -- Holding messages and threads, these statements wait on realtime.messages, which a request
        -- can hold while it waits on threads. Each lock waits 100 ms at most in the first 47 of
        -- 50 tries, under deadlock_timeout (1 s): a refused try releases every lock it took. The
        -- last 3 wait 1.5 s: Postgres cancels an autovacuum that holds a table once a waiter has
        -- waited deadlock_timeout. A deadlock met in that time refuses the try.
        LOOP
            PERFORM set_config('lock_timeout', CASE WHEN v_tries < 47 THEN '100ms' ELSE '1500ms' END, true);
            BEGIN
                LOCK TABLE public.messages, public.threads IN ACCESS EXCLUSIVE MODE;
                EXECUTE pg_temp.policy_sql('public.threads', 'threads_update_authorized', 'FOR UPDATE',
                                           format('TO authenticated USING %1$s WITH CHECK %1$s', v_update));
                EXECUTE pg_temp.policy_sql('public.threads', 'threads_delete_authorized', 'FOR DELETE',
                                           format('TO authenticated USING %s', v_delete));
                EXECUTE pg_temp.policy_sql('public.messages', 'messages_insert_member', 'FOR INSERT',
                                           format('TO public WITH CHECK %s', v_insert));
                EXIT;
            EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
                v_tries := v_tries + 1;
                IF v_tries = 50 THEN
                    RAISE;
                END IF;
                PERFORM pg_sleep(0.1);
            END;
        END LOOP;
        PERFORM set_config('lock_timeout', '3s', true);
    END IF;

    IF NOT pg_temp.policy_holds('public.forum_settings', 'forum_settings_select_member', '') THEN
        CREATE POLICY forum_settings_select_member ON public.forum_settings FOR SELECT
            USING (channel_id IN (SELECT public.current_user_viewable_channel_ids()));
    END IF;
    IF NOT pg_temp.policy_holds('public.forum_settings', 'forum_settings_service_role', '') THEN
        CREATE POLICY forum_settings_service_role ON public.forum_settings TO service_role
            USING (true) WITH CHECK (true);
    END IF;
    IF NOT pg_temp.policy_holds('public.forum_tags', 'forum_tags_select_member', '') THEN
        CREATE POLICY forum_tags_select_member ON public.forum_tags FOR SELECT
            USING (channel_id IN (SELECT public.current_user_viewable_channel_ids()));
    END IF;
    IF NOT pg_temp.policy_holds('public.forum_tags', 'forum_tags_service_role', '') THEN
        CREATE POLICY forum_tags_service_role ON public.forum_tags TO service_role
            USING (true) WITH CHECK (true);
    END IF;
END;
$$;

-- As harmony_private.thread_send_permission, for any caller: a caller with a profile hears
-- SEND_MESSAGES_IN_THREADS, as for an unknown thread, of a thread in a channel it cannot view
-- (can_view_channel).
CREATE OR REPLACE FUNCTION public.channel_send_permission(p_thread_id uuid, p_user_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT CASE
        WHEN p_thread_id IS NULL OR v.permission = 'SEND_MESSAGES_IN_THREADS' THEN v.permission
        WHEN public.get_current_profile_id() IS NOT NULL
             AND NOT public.can_view_channel(public.get_current_profile_id(), t.channel_id)
            THEN 'SEND_MESSAGES_IN_THREADS'
        ELSE v.permission
    END
      FROM (SELECT harmony_private.thread_send_permission(p_thread_id, p_user_id) AS permission) v
      LEFT JOIN public.threads t ON t.id = p_thread_id
$$;

-- In this transaction: threads_delete_authorized keeps a creator from deleting others' messages.
-- The name sorts before RI_ConstraintTrigger_*: the trigger fires before the action of
-- messages_thread_id_fkey, while thread_id still names the thread.
CREATE OR REPLACE TRIGGER "A_threads_delete_messages"
    AFTER DELETE ON public.threads
    FOR EACH ROW EXECUTE FUNCTION public.delete_thread_messages();

COMMIT;
