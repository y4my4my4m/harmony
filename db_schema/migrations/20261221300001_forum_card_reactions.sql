-- list_forum_posts: the starter carries its reactions, one entry per emoji.
--
-- starter.reactions holds the columns of get_batch_message_reactions without the reactors, in the
-- order the emoji were first added; emoji_removed stands for their metadata.emoji_removed
-- (admin_purge_emoji). A post's card shows the most used one. reaction_count and reacted stay the
-- forum's default reaction, which clients before 1.9.11 draw. Otherwise as
-- 20261203100002_forum_bot_posts.sql.

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.list_forum_posts(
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
                          'id', b.id, 'display_name', b.display_name, 'avatar_url', b.avatar_url) END,
               'reactions', COALESCE(r.groups, '[]'::jsonb)) END,
           COALESCE(r.n, 0)::integer,
           COALESCE(r.mine, false),
           p.auto_archived,
           GREATEST(COALESCE(rs.last_read_at, (SELECT joined.at FROM joined)),
                    CASE WHEN lm.user_id = (SELECT me.id FROM me) THEN p.last_message_at END)
      FROM listed p
      LEFT JOIN bots b ON b.id = p.s_bot_id
      LEFT JOIN LATERAL (
          SELECT jsonb_agg(jsonb_build_object(
                     'emoji_id', g.emoji_id, 'custom_emoji_content', g.custom_emoji_content,
                     'emoji_name', COALESCE(e.name, g.custom_emoji_content),
                     'emoji_url', COALESCE(e.url, g.remote_url), 'emoji_removed', g.removed,
                     'reaction_count', g.n, 'current_user_reacted', g.mine)
                     ORDER BY g.first_at, g.emoji_id, g.custom_emoji_content) AS groups,
                 sum(g.n) FILTER (WHERE g.is_default) AS n,
                 bool_or(g.mine) FILTER (WHERE g.is_default) AS mine
            FROM (SELECT c.*,
                         (fs.default_reaction_emoji_id IS NOT NULL AND c.emoji_id = fs.default_reaction_emoji_id)
                         OR (fs.default_reaction_emoji IS NOT NULL AND c.emoji_id IS NULL
                             AND c.custom_emoji_content = fs.default_reaction_emoji) AS is_default
                    FROM (SELECT x.emoji_id, x.custom_emoji_content, count(*) AS n, min(x.created_at) AS first_at,
                                 COALESCE(bool_or(x.user_id = (SELECT me.id FROM me)), false) AS mine,
                                 COALESCE(bool_or(x.metadata -> 'emoji_removed' = 'true'::jsonb), false) AS removed,
                                 max(x.metadata ->> 'remote_emoji_url') AS remote_url
                            FROM public.reactions x
                           WHERE p.s_id IS NOT NULL AND x.message_id = p.s_id
                           GROUP BY x.emoji_id, x.custom_emoji_content) c
                    LEFT JOIN fs ON true) g
            LEFT JOIN public.emojis e ON e.id = g.emoji_id) r ON true
      LEFT JOIN public.thread_read_state rs
             ON rs.thread_id = p.id AND rs.user_id = (SELECT me.id FROM me)
      LEFT JOIN public.messages lm ON lm.id = p.last_message_id
     ORDER BY (p.pinned AND p_archived IS NOT TRUE) DESC, p.sort_key DESC, p.id DESC
     LIMIT LEAST(GREATEST(COALESCE(p_limit, 30), 1), 100)
$$;

REVOKE ALL ON FUNCTION public.list_forum_posts(uuid, text, uuid[], text, boolean, integer, timestamptz, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_forum_posts(uuid, text, uuid[], text, boolean, integer, timestamptz, uuid) TO authenticated, service_role;

COMMIT;
