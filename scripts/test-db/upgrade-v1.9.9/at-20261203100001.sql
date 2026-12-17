-- After 20261203100001, before 20261203100002 (scripts/check-upgrade.sh): renaming t1, a thread of a
-- federated server hosted here, queues its federation job, which marks a thread with no federation
-- status 'queued'. The update raises nothing and warns nothing.
\set ON_ERROR_STOP 1

-- Ends the autovacuum stopped-20261203100001.sql slowed.
ALTER SYSTEM RESET autovacuum_naptime;
SELECT pg_reload_conf();
TRUNCATE auth.audit_log_entries;
ALTER TABLE auth.audit_log_entries RESET (autovacuum_vacuum_threshold, autovacuum_vacuum_scale_factor,
                                          autovacuum_vacuum_cost_delay, autovacuum_vacuum_cost_limit);

SET session_replication_role = replica;
UPDATE public.threads SET federation_status = NULL WHERE id = '70000000-0000-4000-8000-000000000001';
SET session_replication_role = origin;

UPDATE public.threads SET name = 'open thread, renamed' WHERE id = '70000000-0000-4000-8000-000000000001';

DO $$
BEGIN
    IF (SELECT federation_status FROM public.threads WHERE id = '70000000-0000-4000-8000-000000000001')
       IS DISTINCT FROM 'queued' THEN
        RAISE EXCEPTION 'thread t1 renamed between 20261203100001 and 20261203100002 queued no federation job';
    END IF;
END;
$$;
