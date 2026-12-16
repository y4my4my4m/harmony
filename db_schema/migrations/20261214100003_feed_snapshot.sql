-- The database clock and the transaction ids around it, and where each feed stopped, for the bot
-- gateway's stamp feeds (thread_state_changes, forum_setting_changes;
-- 20261203200001_forum_bridge_feed.sql).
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
-- bot_gateway_feeds: where each stamp feed of a gateway stopped (bot-gateway StampFeed), one row
-- per gateway name (BOT_GATEWAY_ID, 'default' unset) and feed (its rpc). position is the cursor:
-- every row stamped at or before it was handed over. state:
--   floor  microseconds since the epoch; rows stamped at or before it predate the feed's first start
--   seen   [[key, micros], ...]  rows handed over at or after the window start, with that stamp
--   held   [[key, micros, tries], ...]  rows not delivered yet, with their failed handovers
-- Written after a poll that handed rows over, at most once a minute otherwise, and at shutdown.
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

CREATE TABLE IF NOT EXISTS public.bot_gateway_feeds (
    gateway  text NOT NULL,
    feed     text NOT NULL,
    position timestamptz NOT NULL,
    state    jsonb NOT NULL DEFAULT '{}'::jsonb,
    saved_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (gateway, feed),
    CONSTRAINT bot_gateway_feeds_gateway_length CHECK (char_length(gateway) BETWEEN 1 AND 100),
    CONSTRAINT bot_gateway_feeds_state_object CHECK (jsonb_typeof(state) = 'object')
);

COMMENT ON TABLE public.bot_gateway_feeds IS
    'Where each stamp feed of a bot gateway stopped; a restarted gateway resumes from it (service role).';

ALTER TABLE public.bot_gateway_feeds ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.bot_gateway_feeds FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.bot_gateway_feeds TO service_role;

COMMIT;

-- The policy, in a transaction of its own, created when absent: a policy statement locks
-- supautils' auth, realtime and storage tables to COMMIT (20261203100001).
BEGIN;

SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.bot_gateway_feeds'::regclass
                                              AND polname = 'bot_gateway_feeds_service_role') THEN
        CREATE POLICY bot_gateway_feeds_service_role ON public.bot_gateway_feeds
            AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END;
$$;

COMMIT;
