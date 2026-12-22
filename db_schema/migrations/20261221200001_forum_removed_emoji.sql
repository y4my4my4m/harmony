-- save_forum_tags and update_forum_settings keep an emoji the tag or the forum already has.
--
-- remove_emoji sets emojis.deleted_at and leaves forum_tags.emoji_id and
-- forum_settings.default_reaction_emoji_id in place. The forum's settings form sends every tag
-- and the default reaction back on each save, so one removed emoji refused the whole form
-- (FORUM_EMOJI_UNKNOWN), a rename of another tag included. A removed emoji is still refused on a
-- tag or a forum that does not have it. Otherwise both are as 20261203100001_forum_channels.sql.

BEGIN;

SET LOCAL lock_timeout = '5s';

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
         WHERE e.id = p_default_reaction_emoji_id AND e.server_id = v_server AND e.deleted_at IS NULL)
       AND NOT EXISTS (
        SELECT 1 FROM public.forum_settings s
         WHERE s.channel_id = p_channel_id AND s.default_reaction_emoji_id = p_default_reaction_emoji_id) THEN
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
                            WHERE e.id = v_emoji_id AND e.server_id = v_server AND e.deleted_at IS NULL)
               AND NOT EXISTS (SELECT 1 FROM public.forum_tags ft
                                WHERE ft.channel_id = p_channel_id AND ft.id::text = lower(v_item ->> 'id')
                                  AND ft.emoji_id = v_emoji_id) THEN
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
