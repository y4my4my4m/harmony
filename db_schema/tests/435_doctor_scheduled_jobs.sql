-- self-host/doctor.sh, check_scheduled_jobs: its query, run against stand-ins for cron.job and
-- cron.job_run_details. The text between the $doctor$ marks is the script's;
-- tests/unit/selfHostDoctorJobs.test.ts fails when the two differ.
--
-- The answer is one row as psql -tA prints it: jobs on another port | active jobs | failing.
--
--   1 sweep     failed to connect, no start_time or end_time
--   2 purge     failed to connect, both times
--   3 (no name) failed to connect, no times
--   4 healed    failed to connect, then succeeded
--   5 weekly    failed three days ago
--   6 stopped   failed, not active
--   7 restored  on another port of this server
--   8 remote    on another port of another host

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(9);

CREATE TEMP TABLE job (
    jobid bigint, schedule text, command text, nodename text, nodeport integer,
    database text, username text, active boolean, jobname text) ON COMMIT DROP;
CREATE TEMP TABLE job_run_details (
    jobid bigint, runid bigint, job_pid integer, database text, username text, command text,
    status text, return_message text, start_time timestamptz, end_time timestamptz) ON COMMIT DROP;

CREATE FUNCTION pg_temp.doctor_query() RETURNS text LANGUAGE sql AS $f$ SELECT $doctor$
SELECT count(*) FILTER (WHERE j.nodeport <> current_setting('port')::integer
                          AND (j.nodename IN (coalesce(nullif(current_setting('cron.host', true), ''), 'localhost'),
                                              'localhost', '127.0.0.1', '::1', '')
                               OR j.nodename LIKE '/%')),
       count(*),
       coalesce(string_agg(coalesce(j.jobname, 'job ' || j.jobid) || ' (' || last.msg || ')', ', '
                           ORDER BY j.jobname, j.jobid)
                  FILTER (WHERE last.status = 'failed'
                            AND (last.start_time IS NULL OR last.start_time > now() - interval '1 day')), '')
  FROM cron.job j
  LEFT JOIN LATERAL (
        SELECT d.status, d.start_time,
               left(regexp_replace(coalesce(d.return_message, ''), '[|\s]+', ' ', 'g'), 40) AS msg
          FROM cron.job_run_details d
         WHERE d.jobid = j.jobid
         ORDER BY d.runid DESC LIMIT 1) last ON true
 WHERE j.active;
$doctor$ $f$;

CREATE FUNCTION pg_temp.doctor() RETURNS text LANGUAGE plpgsql AS $f$
DECLARE
    v_wrong bigint;
    v_active bigint;
    v_failing text;
BEGIN
    EXECUTE replace(pg_temp.doctor_query(), 'cron.job', 'pg_temp.job') INTO v_wrong, v_active, v_failing;
    RETURN v_wrong || '|' || v_active || '|' || v_failing;
END;
$f$;
CREATE FUNCTION pg_temp.add_job(p_id bigint, p_name text, p_active boolean DEFAULT true,
                                p_host text DEFAULT 'localhost', p_port_offset integer DEFAULT 0)
RETURNS void LANGUAGE sql AS $f$
    INSERT INTO pg_temp.job (jobid, schedule, command, nodename, nodeport, database, username, active, jobname)
    VALUES (p_id, '* * * * *', 'SELECT 1', p_host, current_setting('port')::integer + p_port_offset,
            'postgres', 'postgres', p_active, p_name);
$f$;
CREATE FUNCTION pg_temp.add_run(p_job bigint, p_run bigint, p_status text, p_message text,
                                p_start timestamptz DEFAULT NULL, p_end timestamptz DEFAULT NULL)
RETURNS void LANGUAGE sql AS $f$
    INSERT INTO pg_temp.job_run_details (jobid, runid, database, username, command, status, return_message, start_time, end_time)
    VALUES (p_job, p_run, 'postgres', 'postgres', 'SELECT 1', p_status, p_message, p_start, p_end);
$f$;

SELECT is(pg_temp.doctor(), '0|0|', 'no jobs: nothing wrong, nothing failing');

SELECT pg_temp.add_job(1, 'sweep');
SELECT pg_temp.add_run(1, 10, 'succeeded', '1 row', now() - interval '2 hours', now() - interval '2 hours');
SELECT is(pg_temp.doctor(), '0|1|', 'a job whose run succeeded');
SELECT pg_temp.add_run(1, 11, 'failed', 'connection failed');
SELECT is(pg_temp.doctor(), '0|1|sweep (connection failed)',
    'its next run fails to connect and has no start_time: the latest run, by runid, failed');

SELECT pg_temp.add_job(2, 'purge');
SELECT pg_temp.add_run(2, 12, 'failed', 'connection failed', now(), now());
SELECT pg_temp.add_job(3, NULL);
SELECT pg_temp.add_run(3, 13, 'failed', 'connection failed');
SELECT is(pg_temp.doctor(), '0|3|purge (connection failed), sweep (connection failed), job 3 (connection failed)',
    'a failed connection with both times, and a job without a name by its id');

SELECT pg_temp.add_job(4, 'healed');
SELECT pg_temp.add_run(4, 14, 'failed', 'connection failed');
SELECT pg_temp.add_run(4, 15, 'succeeded', '1 row', now(), now());
SELECT pg_temp.add_job(5, 'weekly');
SELECT pg_temp.add_run(5, 16, 'failed', 'ERROR:  division by zero', now() - interval '3 days', now() - interval '3 days');
SELECT pg_temp.add_job(6, 'stopped', false);
SELECT pg_temp.add_run(6, 17, 'failed', 'connection failed');
SELECT is(pg_temp.doctor(), '0|5|purge (connection failed), sweep (connection failed), job 3 (connection failed)',
    'not listed: a job that succeeded since, a failure that started over a day ago, an inactive job');

SELECT pg_temp.add_job(7, 'restored', true, 'localhost', 10000);
SELECT pg_temp.add_job(8, 'remote', true, 'db.other.example', 10000);
SELECT is(split_part(pg_temp.doctor(), '|', 1) || '|' || split_part(pg_temp.doctor(), '|', 2), '1|7',
    'a job on another port of this server is counted; one on another host is not');

-- The answer is split on | and read as one line.
SELECT pg_temp.add_run(7, 18, 'failed', E'ERROR:  relation "a|b" does not exist\nLINE 1: SELECT * FROM "a|b"', now(), now());
SELECT is(split_part(pg_temp.doctor(), '|', 3),
    'purge (connection failed), restored (ERROR: relation "a b" does not exist LIN), sweep (connection failed), job 3 (connection failed)',
    'a message is cut to 40 characters, its bars and line breaks turned to spaces');
SELECT is(array_length(string_to_array(pg_temp.doctor(), '|'), 1), 3, 'three fields whatever a message holds');

DELETE FROM pg_temp.job_run_details WHERE status = 'failed';
SELECT is(pg_temp.doctor(), '1|7|', 'with the failed runs gone nothing is failing');

SELECT * FROM finish();
ROLLBACK;
