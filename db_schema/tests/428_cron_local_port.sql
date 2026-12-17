-- 20261205100001_cron_local_port.sql: jobs scheduled on another install's port point at this
-- server's port again; jobs on another host keep theirs.
--
--   e428-local   localhost on 15432, as restored from an install on that port
--   e428-socket  a socket directory on 15432
--   e428-remote  another host on 15432
--   e428-ok      localhost on this server's port
--
-- cron.job takes UPDATE from a superuser only; the file runs as supabase_admin over 127.0.0.1
-- (trusted), the role bootstrap.sh and harmony repair call the function as.
\set QUIET on
\connect "host=127.0.0.1 user=supabase_admin dbname=postgres"
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(8);

CREATE FUNCTION pg_temp.has_cron() RETURNS boolean LANGUAGE sql AS
  $$ SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') $$;
CREATE FUNCTION pg_temp.job(p_name text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  SELECT nodename || ':' || nodeport INTO v FROM cron.job WHERE jobname = p_name;
  RETURN v;
END $$;

SELECT ok(NOT has_function_privilege('anon', 'public.cron_local_port_repair()', 'EXECUTE')
          AND NOT has_function_privilege('authenticated', 'public.cron_local_port_repair()', 'EXECUTE')
          AND NOT has_function_privilege('service_role', 'public.cron_local_port_repair()', 'EXECUTE'),
          'cron_local_port_repair: no API role executes it');

DO $$
BEGIN
  IF NOT pg_temp.has_cron() THEN RETURN; END IF;
  PERFORM cron.schedule(n, '0 0 1 1 *', 'SELECT 1')
     FROM unnest(ARRAY['e428-local', 'e428-socket', 'e428-remote', 'e428-ok']) AS n;
  UPDATE cron.job SET nodename = 'localhost', nodeport = 15432 WHERE jobname = 'e428-local';
  UPDATE cron.job SET nodename = '/var/run/postgresql', nodeport = 15432 WHERE jobname = 'e428-socket';
  UPDATE cron.job SET nodename = 'db.other.example', nodeport = 15432 WHERE jobname = 'e428-remote';
  UPDATE cron.job SET nodename = 'localhost', nodeport = current_setting('port')::integer WHERE jobname = 'e428-ok';
END $$;

SELECT CASE WHEN pg_temp.has_cron()
  THEN is(public.cron_local_port_repair(), 2, 'the local and the socket job change')
  ELSE skip('pg_cron not installed') END;
SELECT CASE WHEN pg_temp.has_cron()
  THEN is(pg_temp.job('e428-local'), 'localhost:' || current_setting('port'), 'a localhost job takes this server''s port')
  ELSE skip('pg_cron not installed') END;
SELECT CASE WHEN pg_temp.has_cron()
  THEN is(pg_temp.job('e428-socket'), '/var/run/postgresql:' || current_setting('port'), 'a socket job takes this server''s port')
  ELSE skip('pg_cron not installed') END;
SELECT CASE WHEN pg_temp.has_cron()
  THEN is(pg_temp.job('e428-remote'), 'db.other.example:15432', 'a job on another host keeps its port')
  ELSE skip('pg_cron not installed') END;
SELECT CASE WHEN pg_temp.has_cron()
  THEN is(pg_temp.job('e428-ok'), 'localhost:' || current_setting('port'), 'a job on this server''s port stays')
  ELSE skip('pg_cron not installed') END;
SELECT CASE WHEN pg_temp.has_cron()
  THEN is(public.cron_local_port_repair(), 0, 'a second run changes nothing')
  ELSE skip('pg_cron not installed') END;

CREATE FUNCTION pg_temp.off_port() RETURNS integer LANGUAGE plpgsql AS $$
DECLARE v integer;
BEGIN
  SELECT count(*) INTO v FROM cron.job
   WHERE nodeport <> current_setting('port')::integer AND nodename IN ('localhost', '127.0.0.1', '::1', '');
  RETURN v;
END $$;
SELECT CASE WHEN pg_temp.has_cron()
  THEN is(pg_temp.off_port(), 0, 'every local job the migrations scheduled is on this server''s port')
  ELSE skip('pg_cron not installed') END;

SELECT * FROM finish();
ROLLBACK;
