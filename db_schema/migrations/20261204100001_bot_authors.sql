-- Bot authors for the client's profile cache, many at once.
--
-- get_bot_authors(ids) returns id, username, display_name and avatar_url for each bot of the
-- first 100 ids the caller may see: a public bot, a bot the caller owns, any bot for an instance
-- admin, or a bot with an installation in a server where the caller holds an accepted
-- membership. Ids the caller may not see, and unknown ids, return no row.
--
-- Deviation from get_bot_profile (20261006000001): an inactive bot and an inactive installation
-- still resolve. Messages outlive both; a bot removed from a server keeps its name and avatar on
-- what it wrote there. The profile card stays on get_bot_profile, which hides them.
--
-- SECURITY DEFINER for the reason get_bot_profile is: bots shows a member public bots and their
-- own only. Owned by get_bot_profile's owner, which that migration verified reads bots,
-- bot_server_permissions and user_servers past their policies. anon executes it and sees public
-- bots only, as the bots table policy already shows them.

BEGIN;

CREATE OR REPLACE FUNCTION public.get_bot_authors(p_bot_ids uuid[])
RETURNS TABLE (id uuid, username text, display_name text, avatar_url text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT b.id, b.username, b.display_name, b.avatar_url
      FROM public.bots b
     WHERE b.id = ANY ((p_bot_ids)[1:100])
       AND (b.is_public IS TRUE
            OR b.owner_id = public.get_current_profile_id()
            OR public.is_current_user_admin()
            OR EXISTS (SELECT 1
                         FROM public.bot_server_permissions i
                         JOIN public.user_servers us ON us.server_id = i.server_id
                        WHERE i.bot_id = b.id
                          AND us.user_id = public.get_current_profile_id()
                          AND us.status = 'accepted'));
$$;
COMMENT ON FUNCTION public.get_bot_authors(uuid[]) IS
    'Bots as message authors, first 100 ids: public, owned, read by an instance admin, or ever installed in a server the caller belongs to. Inactive bots included.';

DO $$
DECLARE
    v_owner name;
BEGIN
    SELECT pg_get_userbyid(p.proowner) INTO v_owner
      FROM pg_proc p WHERE p.oid = 'public.get_bot_profile(uuid)'::regprocedure;
    IF v_owner IS DISTINCT FROM (SELECT pg_get_userbyid(p.proowner) FROM pg_proc p
                                  WHERE p.oid = 'public.get_bot_authors(uuid[])'::regprocedure) THEN
        EXECUTE format('ALTER FUNCTION public.get_bot_authors(uuid[]) OWNER TO %I', v_owner);
        RAISE NOTICE 'get_bot_authors now owned by %', v_owner;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.get_bot_authors(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_bot_authors(uuid[]) TO anon, authenticated, service_role;

COMMIT;
