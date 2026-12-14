-- Drive links over federation.
--
-- A message links to a Drive file of this instance by its address (/d/<token>, or the 1.8.11
-- /drive/file/<id>). Leaving the instance, such a message carries the file itself when the
-- message's room reads it: the same capability URL an upload carries, so another instance shows
-- it to its members as the sender's instance shows it to its own.
--
-- federation_drive_link_files(channel, conversation, tokens, file ids, author)
--   The linked files a message of the room carries: message_media files in Drive whose general
--   access is "Anyone with the link" (drive_link_public_file), and, in a channel, those a live
--   share admits the room through (scope channel on the channel, scope server on its server).
--   In a channel, none when the author lacks ATTACH_FILES there (has_permission, on a server
--   hosted here or a copy): the host refuses a member's message carrying a file without it, and
--   the link leaves as a link. A message with no author (a bot, a webhook) is not checked, as
--   enforce_message_attach_files checks clients alone. server_share: a share with the server
--   alone admits the file, which federation_media_access refuses to the public audience '*'.
--   A conversation carries public files only: a share with a person admits accounts of this
--   instance alone (drive_share_file). At most 10 files.
--
-- federation_media_access, as 20261026700002_federation_read_scope.sql, plus a branch for such a
--   file: admitted while it is public, or while a live share admits a room the domain receives
--   (scope channel: federation_room_media_access; scope server: an instance with an accepted
--   member of the server hosted here, or the host of a server held as a copy). The share is
--   read on each request: an unshared or expired file stops loading on every instance.
--
-- Converges by state.

BEGIN;

DROP FUNCTION IF EXISTS public.federation_drive_link_files(uuid, uuid, text[], uuid[]);

CREATE OR REPLACE FUNCTION public.federation_drive_link_files(
    p_channel_id uuid,
    p_conversation_id uuid,
    p_tokens text[],
    p_file_ids uuid[],
    p_author uuid DEFAULT NULL)
RETURNS TABLE (link_token text, file_id uuid, path text, name text, mime_type text, size_bytes bigint,
               server_share boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_server uuid;
BEGIN
    IF current_setting('role', true) IN ('anon', 'authenticated') THEN
        RAISE EXCEPTION 'federation_drive_link_files is for service callers' USING ERRCODE = '42501';
    END IF;
    IF NOT public.drive_enabled() OR (p_channel_id IS NULL AND p_conversation_id IS NULL) THEN
        RETURN;
    END IF;
    IF p_channel_id IS NOT NULL THEN
        SELECT c.server_id INTO v_server FROM public.channels c WHERE c.id = p_channel_id;
        IF p_author IS NOT NULL
           AND NOT public.has_permission(p_author, v_server, 'ATTACH_FILES', p_channel_id) THEN
            RETURN;
        END IF;
    END IF;

    RETURN QUERY
    SELECT f.link_token, f.id, f.path, f.name, f.mime_type, f.size_bytes,
           NOT (a.anyone OR a.by_channel)
      FROM public.drive_files f
     CROSS JOIN LATERAL (
         SELECT EXISTS (SELECT 1 FROM public.drive_link_public_file(f.link_token)) AS anyone,
                p_channel_id IS NOT NULL AND EXISTS (
                    SELECT 1 FROM public.drive_shares s
                     WHERE s.file_id = f.id AND s.scope = 'channel' AND s.target_id = p_channel_id
                       AND (s.expires_at IS NULL OR s.expires_at > now())) AS by_channel,
                p_channel_id IS NOT NULL AND EXISTS (
                    SELECT 1 FROM public.drive_shares s
                     WHERE s.file_id = f.id AND s.scope = 'server' AND s.target_id = v_server
                       AND (s.expires_at IS NULL OR s.expires_at > now())) AS by_server) a
     WHERE (f.link_token = ANY (COALESCE(p_tokens, '{}'::text[]))
            OR f.id = ANY (COALESCE(p_file_ids, '{}'::uuid[])))
       AND f.bucket = 'message_media'
       AND f.state IN ('drive', 'ephemeral')
       AND (a.anyone OR a.by_channel OR a.by_server)
     ORDER BY f.created_at, f.id
     LIMIT 10;
END;
$$;

COMMENT ON FUNCTION public.federation_drive_link_files(uuid, uuid, text[], uuid[], uuid) IS
    'Drive files a message of the room links to and carries over federation: public, or shared with the room, for an author who may attach files there (federation-backend, service role).';
REVOKE ALL ON FUNCTION public.federation_drive_link_files(uuid, uuid, text[], uuid[], uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.federation_drive_link_files(uuid, uuid, text[], uuid[], uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.federation_media_access(p_name text, p_domain text)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_kind text := split_part(p_name, '/', 1);
    v_room text := split_part(p_name, '/', 2);
    v_domain text := lower(btrim(p_domain));
BEGIN
    IF current_setting('role', true) IN ('anon', 'authenticated') THEN
        RAISE EXCEPTION 'federation_media_access is for service callers' USING ERRCODE = '42501';
    END IF;
    IF p_domain IS NULL OR btrim(p_domain) = '' THEN
        RETURN false;
    END IF;

    IF EXISTS (SELECT 1 FROM public.drive_files f
                WHERE f.bucket = 'message_media' AND f.path = p_name
                  AND f.state NOT IN ('drive', 'ephemeral')) THEN
        RETURN false;
    END IF;

    -- A Drive file a message links to (federation_drive_link_files): while public, or while a
    -- live share admits a room the domain receives.
    IF EXISTS (
        SELECT 1 FROM public.drive_files f
         WHERE f.bucket = 'message_media' AND f.path = p_name
           AND public.drive_enabled()
           AND (EXISTS (SELECT 1 FROM public.drive_link_public_file(f.link_token))
                OR EXISTS (
                    SELECT 1 FROM public.drive_shares s
                     WHERE s.file_id = f.id
                       AND (s.expires_at IS NULL OR s.expires_at > now())
                       AND CASE s.scope
                             WHEN 'channel' THEN public.federation_room_media_access('c', s.target_id, v_domain)
                             WHEN 'server' THEN v_domain <> '*' AND EXISTS (
                                 SELECT 1 FROM public.servers sv
                                  WHERE sv.id = s.target_id
                                    AND CASE WHEN sv.is_local_server IS FALSE
                                             THEN lower(substring(COALESCE(sv.federation_inbox_url, sv.ap_id)
                                                                  FROM '^https?://([^/:?#]+)')) = v_domain
                                             ELSE sv.federation_enabled IS TRUE AND EXISTS (
                                                 SELECT 1 FROM public.user_servers us
                                                  WHERE us.server_id = sv.id
                                                    AND us.status = 'accepted'
                                                    AND lower(us.member_instance) = v_domain)
                                        END)
                             ELSE false
                           END))) THEN
        RETURN true;
    END IF;

    -- Named by messages, all of them deleted: gone from the room, as for local members.
    IF EXISTS (SELECT 1 FROM public.messages m
                WHERE public.message_media_refs(m.content, m.media_paths) @> ARRAY[p_name]
                  AND m.is_deleted IS TRUE)
       AND NOT EXISTS (SELECT 1 FROM public.messages m
                        WHERE public.message_media_refs(m.content, m.media_paths) @> ARRAY[p_name]
                          AND m.is_deleted IS NOT TRUE) THEN
        RETURN false;
    END IF;

    IF v_kind IN ('c', 'd')
       AND v_room ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       AND public.federation_room_media_access(v_kind, v_room::uuid, p_domain) THEN
        RETURN true;
    END IF;

    RETURN EXISTS (
        SELECT 1 FROM public.messages m
         WHERE public.message_media_refs(m.content, m.media_paths) @> ARRAY[p_name]
           AND m.is_deleted IS NOT TRUE
           AND public.federation_room_media_access(
                   CASE WHEN m.channel_id IS NOT NULL THEN 'c' ELSE 'd' END,
                   coalesce(m.channel_id, m.conversation_id),
                   p_domain));
END;
$function$;

REVOKE ALL ON FUNCTION public.federation_media_access(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.federation_media_access(text, text) TO service_role;

COMMIT;
