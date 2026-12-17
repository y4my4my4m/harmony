-- The federation worker's reads and moves of federation_delivery_queue (federation-backend
-- activitypub/DeliveryQueue.ts). Service role only.
--
-- An instance is the lowercased host[:port] of a row's target_inbox_url; target_domain holds the
-- host name alone. Priority 10 is a paced row (DeliveryQueue.PACED_PRIORITY), 1 to 9 a live one.
-- The paced rows of one DeliveryQueue.pace call share target_inbox_url and created_at: a batch.
--
-- federation_due_deliveries(now, live rows, paced rows, rows per instance)
--   Pending rows due at p_now: live ones by priority and age, paced ones by due time, each
--   instance's first p_instance_rows of each kind, at most p_live_rows live and p_paced_rows paced
--   in all. Live rows first. One instance's backlog leaves every other instance its share.
--   The live rows are those of p_live_rows / p_instance_rows instances, whole shares: an
--   unreachable instance uses one row of its own and takes no place of another. The instances are
--   picked by the priority of their first row, then in an order that changes with p_now: by age,
--   the backlogs of more unreachable ones than a pass takes keep every younger row out.
--
-- federation_paced_hold(paced row, step ms)
--   After paced row p_id failed and waits for its next attempt: the untried rows of its batch
--   follow that attempt, p_step_ms apart, in their order; a row already later stays. Returns the
--   rows moved.
--
-- federation_paced_after(inbox)
--   Due time of the last untried paced row of the inbox, rows of a batch holding a row in retry
--   left out; NULL when there is none.
--
-- Converges by state.

BEGIN;

CREATE OR REPLACE FUNCTION public.federation_due_deliveries(
    p_now timestamptz, p_live_rows integer, p_paced_rows integer, p_instance_rows integer)
RETURNS SETOF public.federation_delivery_queue
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
    WITH due AS (
        SELECT q.id, q.priority, q.created_at, q.next_attempt_at,
               coalesce(lower(substring(q.target_inbox_url FROM '^[A-Za-z][A-Za-z0-9+.-]*://([^/?#]+)')), '') AS instance
          FROM public.federation_delivery_queue q
         WHERE q.status = 'pending'
           AND q.next_attempt_at <= p_now
    ), numbered AS (
        SELECT d.id, d.priority, d.created_at, d.instance,
               row_number() OVER (PARTITION BY d.instance ORDER BY d.priority, d.created_at, d.id) AS n
          FROM due d
         WHERE d.priority < 10
    ), live AS (
        SELECT r.id, 0 AS lane, r.priority, r.created_at AS at
          FROM numbered r
         WHERE r.n <= p_instance_rows
           AND r.instance IN (SELECT f.instance
                                FROM numbered f
                               WHERE f.n = 1
                               ORDER BY f.priority, md5(concat(f.instance, p_now))
                               LIMIT p_live_rows / p_instance_rows)
    ), paced AS (
        SELECT r.id, 1 AS lane, 10 AS priority, r.next_attempt_at AS at
          FROM (SELECT d.id, d.next_attempt_at,
                       row_number() OVER (PARTITION BY d.instance ORDER BY d.next_attempt_at, d.id) AS n
                  FROM due d
                 WHERE d.priority = 10) r
         WHERE r.n <= p_instance_rows
         ORDER BY r.next_attempt_at, r.id
         LIMIT p_paced_rows
    ), picked AS (
        SELECT * FROM live
        UNION ALL
        SELECT * FROM paced
    )
    SELECT q.*
      FROM picked p
      JOIN public.federation_delivery_queue q ON q.id = p.id
     ORDER BY p.lane, p.priority, p.at, p.id;
$$;

COMMENT ON FUNCTION public.federation_due_deliveries(timestamptz, integer, integer, integer) IS
    'Due deliveries of a retry pass, live then paced, at most p_instance_rows of each per instance (federation-backend, service role).';
REVOKE ALL ON FUNCTION public.federation_due_deliveries(timestamptz, integer, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.federation_due_deliveries(timestamptz, integer, integer, integer) TO service_role;

CREATE OR REPLACE FUNCTION public.federation_paced_hold(p_id uuid, p_step_ms integer)
RETURNS integer
LANGUAGE sql
SET search_path = public, pg_temp
AS $$
    WITH failed AS (
        SELECT f.id, f.target_inbox_url, f.created_at, f.next_attempt_at
          FROM public.federation_delivery_queue f
         WHERE f.id = p_id
           AND f.status = 'pending'
           AND f.priority = 10
    ), later AS (
        SELECT q.id,
               f.next_attempt_at
                 + make_interval(secs => p_step_ms / 1000.0) * row_number() OVER (ORDER BY q.next_attempt_at, q.id) AS slot
          FROM failed f
          JOIN public.federation_delivery_queue q
            ON q.target_inbox_url = f.target_inbox_url
           AND q.created_at = f.created_at
           AND q.id <> f.id
         WHERE q.status = 'pending'
           AND q.priority = 10
           AND q.attempts = 0
    ), moved AS (
        UPDATE public.federation_delivery_queue q
           SET next_attempt_at = l.slot
          FROM later l
         WHERE q.id = l.id
           AND q.next_attempt_at < l.slot
        RETURNING 1
    )
    SELECT count(*)::integer FROM moved;
$$;

COMMENT ON FUNCTION public.federation_paced_hold(uuid, integer) IS
    'Untried rows of a failed paced row''s batch, moved behind its next attempt (federation-backend, service role).';
REVOKE ALL ON FUNCTION public.federation_paced_hold(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.federation_paced_hold(uuid, integer) TO service_role;

CREATE OR REPLACE FUNCTION public.federation_paced_after(p_inbox text)
RETURNS timestamptz
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT q.next_attempt_at
      FROM public.federation_delivery_queue q
     WHERE q.target_inbox_url = p_inbox
       AND q.status = 'pending'
       AND q.priority = 10
       AND q.attempts = 0
       -- An array is read once, whatever the planner expects of the table.
       AND q.created_at <> ALL (ARRAY(
           SELECT b.created_at
             FROM public.federation_delivery_queue b
            WHERE b.target_inbox_url = p_inbox
              AND b.status = 'pending'
              AND b.priority = 10
              AND b.attempts > 0))
     ORDER BY q.next_attempt_at DESC
     LIMIT 1;
$$;

COMMENT ON FUNCTION public.federation_paced_after(text) IS
    'Due time of the inbox''s last untried paced row outside batches in retry (federation-backend, service role).';
REVOKE ALL ON FUNCTION public.federation_paced_after(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.federation_paced_after(text) TO service_role;

COMMIT;
