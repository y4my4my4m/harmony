-- The database clock and the transaction ids around it, for the bot gateway's stamp feeds
-- (thread_state_changes, forum_setting_changes; 20261203200001_forum_bridge_feed.sql).
--
-- feed_snapshot() -> { now, xmin, next }, xid8 as decimal text: now(), the xmin of
-- pg_current_snapshot(), and pg_current_xact_id(), an id this call takes after the snapshot. A row
-- stamped with clock_timestamp() at or before 'now' was written by a transaction whose id is below
-- 'next'. Once a later snapshot's 'xmin' is at or past 'next', every such transaction has ended,
-- and a read under that later snapshot shows each of those rows that committed.
--
-- Deviation from pg_snapshot_xmax: it is latestCompletedXid + 1 (PostgreSQL 14 and later), and a
-- transaction still running can hold an id at or above it.
--
-- VOLATILE: taking an id needs a read-write transaction.
--
-- Converges by state.

BEGIN;

CREATE OR REPLACE FUNCTION public.feed_snapshot()
RETURNS jsonb
LANGUAGE sql
VOLATILE
SET search_path = public, pg_temp
AS $$
    SELECT jsonb_build_object(
        'now', now(),
        'xmin', pg_snapshot_xmin(pg_current_snapshot())::text,
        'next', pg_current_xact_id()::text);
$$;

COMMENT ON FUNCTION public.feed_snapshot() IS
    'The database clock, the xmin of the current snapshot and an id taken after it (bot gateway, service role).';
REVOKE ALL ON FUNCTION public.feed_snapshot() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.feed_snapshot() TO service_role;

COMMIT;
