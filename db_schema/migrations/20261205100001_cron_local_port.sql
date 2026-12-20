-- Scheduled jobs connect to this database's port.
--
-- pg_cron runs each job over libpq to cron.job.nodename:nodeport. cron.schedule records cron.host
-- and the server's port at the time; pg_dump carries cron.job rows as extension configuration, so
-- a restore onto an install whose Postgres listens on another port keeps the old port, and every
-- job fails with "connection failed" (job_run_details). Measured on har.mony.lol after the
-- 2026-11-24 restore: 23 jobs on 15432, server on 5432, presence-sweep failing every minute.
--
-- cron_local_port_repair() points jobs on this server (cron.host, a loopback name, or a socket
-- directory) at current_setting('port') and returns how many it changed. Jobs on another host
-- keep theirs. pg_cron's cache trigger on cron.job applies the change from the next run.
--
-- SECURITY INVOKER: cron.job row security shows a role its own jobs. bootstrap.sh and
-- harmony repair call it as supabase_admin, which reaches every job; the call below reaches the
-- migration role's own, and skips without UPDATE on cron.job.

BEGIN;

CREATE OR REPLACE FUNCTION public.cron_local_port_repair()
RETURNS integer
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_port  integer := current_setting('port')::integer;
    v_host  text := coalesce(nullif(current_setting('cron.host', true), ''), 'localhost');
    v_count integer;
BEGIN
    IF to_regclass('cron.job') IS NULL THEN
        RETURN 0;
    END IF;
    UPDATE cron.job
       SET nodeport = v_port
     WHERE nodeport IS DISTINCT FROM v_port
       AND (nodename IN (v_host, 'localhost', '127.0.0.1', '::1', '') OR nodename LIKE '/%');
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.cron_local_port_repair() FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.cron_local_port_repair() IS
  'Points pg_cron jobs on this server at its port; returns the number changed. Callers see their own jobs only, a superuser every job.';

DO $$
BEGIN
    RAISE NOTICE 'cron_local_port_repair: % job(s) changed', public.cron_local_port_repair();
EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'cron_local_port_repair: no privilege on cron.job for %; bootstrap.sh repairs as supabase_admin', current_user;
END
$$;

COMMIT;
