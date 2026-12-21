-- A dead endpoint keeps its follows, and a domain that signs a request to this instance is no
-- longer failing. Mirrors Mastodon's DeliveryFailureTracker: a domain failing deliveries for 7 days
-- is unavailable, gets no deliveries and loses no follow; a signed request from it
-- (track_inverse_success!) makes it available again.
--
--   federation_endpoint_health_cleanup_trigger, trigger_cleanup_dead_endpoint(),
--   cleanup_dead_endpoint_users(text)   dropped: marking an endpoint dead deleted every follow of
--                                       the remote profiles behind it and cleared their inboxes
--   federation_domain_answered(domain)  clears is_dead, first_failure_at and consecutive_failures of
--                                       the domain's endpoints, except one last refused with 404 or
--                                       410 (update_endpoint_health's permanent errors); answers the
--                                       number of endpoints changed. service_role only.
--
-- Converges by state: rerunning changes nothing.

BEGIN;

-- Only while it exists: DROP TRIGGER on a table postgres owns, IF EXISTS included, locks
-- supautils' auth, realtime and storage tables to COMMIT (20261203100001).
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgname = 'federation_endpoint_health_cleanup_trigger'
           AND tgrelid = 'public.federation_endpoint_health'::regclass
    ) THEN
        DROP TRIGGER federation_endpoint_health_cleanup_trigger ON public.federation_endpoint_health;
    END IF;
END;
$$;
DROP FUNCTION IF EXISTS public.trigger_cleanup_dead_endpoint();
DROP FUNCTION IF EXISTS public.cleanup_dead_endpoint_users(text);

CREATE OR REPLACE FUNCTION public.federation_domain_answered(p_domain text)
RETURNS integer
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH answered AS (
    UPDATE public.federation_endpoint_health
       SET is_dead = false, first_failure_at = NULL, consecutive_failures = 0, updated_at = now()
     WHERE domain = lower(p_domain)
       AND (is_dead OR first_failure_at IS NOT NULL)
       AND coalesce(last_http_status, 0) NOT IN (404, 410)
    RETURNING 1
  )
  SELECT count(*)::integer FROM answered;
$$;

REVOKE ALL ON FUNCTION public.federation_domain_answered(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.federation_domain_answered(text) TO service_role;

COMMENT ON FUNCTION public.federation_domain_answered(text) IS
'A signed request came from the domain: its endpoints are no longer failing or dead, except those refused with 404 or 410. Answers the number changed.';

COMMIT;
