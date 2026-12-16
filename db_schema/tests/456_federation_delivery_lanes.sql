-- The federation worker's reads and moves of federation_delivery_queue
-- (20261217100006_federation_delivery_lanes.sql):
--   federation_due_deliveries   due rows by instance (host[:port] of the inbox URL), live then
--                               paced, each instance's first p_instance_rows of each kind
--   federation_paced_hold       the untried rows of a failed paced row's batch (inbox and
--                               created_at) follow its next attempt, 2 s apart
--   federation_paced_after      the inbox's last untried paced row outside batches in retry
-- Rows are seeded here with no sender; priority 10 is paced.
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(21);

DELETE FROM public.federation_delivery_queue;

-- target_domain is the host name without its port, as DeliveryQueue stores it.
CREATE FUNCTION pg_temp.row(p_inbox text, p_priority int, p_due interval, p_created timestamptz,
                            p_attempts int, p_status text, p_tag text)
RETURNS void LANGUAGE sql AS $fn$
  INSERT INTO public.federation_delivery_queue
         (target_inbox_url, target_domain, activity_data, status, priority, attempts, max_attempts, created_at, next_attempt_at)
  VALUES (p_inbox, lower(split_part(split_part(split_part(p_inbox, '://', 2), '/', 1), ':', 1)),
          jsonb_build_object('type', 'Delete', 'id', p_tag), p_status, p_priority, p_attempts, 17,
          p_created, now() + p_due)
$fn$;

-- The rows a pass reads, in the order returned.
CREATE FUNCTION pg_temp.due(p_live int, p_paced int, p_per int)
RETURNS TABLE (ord bigint, tag text, instance text, priority int) LANGUAGE sql AS $fn$
  SELECT d.ordinality, d.activity_data ->> 'id', lower(split_part(split_part(d.target_inbox_url, '://', 2), '/', 1)), d.priority
    FROM public.federation_due_deliveries(now(), p_live, p_paced, p_per) WITH ORDINALITY AS d
$fn$;

-- ---------------------------------------------------------------------------
-- federation_due_deliveries
-- ---------------------------------------------------------------------------
-- a.example: 30 paced rows overdue by hours and 20 live rows an hour old. b.example: 5 paced
-- rows due a minute ago, 3 live rows a minute old to a personal inbox. c.example: two instances
-- on one host name, by port, 20 paced rows each.
SELECT pg_temp.row('https://a.example/inbox', 10, -interval '3 hours' + g * interval '2 seconds', now() - interval '3 hours', 0, 'pending', 'ap' || g)
  FROM generate_series(1, 30) g;
SELECT pg_temp.row('https://a.example/inbox', 5, -interval '1 second', now() - interval '1 hour' + g * interval '1 second', 1, 'pending', 'al' || g)
  FROM generate_series(1, 20) g;
SELECT pg_temp.row('https://B.example/inbox', 10, -interval '1 minute' + g * interval '2 seconds', now() - interval '1 minute', 0, 'pending', 'bp' || g)
  FROM generate_series(1, 5) g;
SELECT pg_temp.row('https://b.example/users/x/inbox', 9, -interval '1 second', now() - interval '1 minute' + g * interval '1 second', 1, 'pending', 'bl' || g)
  FROM generate_series(1, 3) g;
SELECT pg_temp.row('http://c.example:8001/inbox', 10, -interval '1 minute' + g * interval '2 seconds', now(), 0, 'pending', 'c1-' || g)
  FROM generate_series(1, 20) g;
SELECT pg_temp.row('http://c.example:8002/inbox', 10, -interval '1 minute' + g * interval '2 seconds', now(), 0, 'pending', 'c2-' || g)
  FROM generate_series(1, 20) g;
-- Not due; not pending.
SELECT pg_temp.row('https://b.example/inbox', 10, interval '1 hour', now(), 0, 'pending', 'later');
SELECT pg_temp.row('https://b.example/inbox', 5, -interval '1 hour', now() - interval '2 hours', 1, 'delivered', 'done');
SELECT pg_temp.row('https://b.example/inbox', 5, -interval '1 hour', now() - interval '2 hours', 3, 'failed', 'gone');

SELECT is((SELECT string_agg(k || '=' || n, ' ' ORDER BY k)
             FROM (SELECT CASE WHEN priority = 10 THEN 'paced' ELSE 'live' END || '@' || instance AS k, count(*) AS n
                     FROM pg_temp.due(50, 250, 15) GROUP BY 1) t),
          'live@a.example=15 live@b.example=3 paced@a.example=15 paced@b.example=5 paced@c.example:8001=15 paced@c.example:8002=15',
          'each instance gives at most 15 rows of each kind; its host is read case-blind, a port apart');
SELECT is((SELECT string_agg(tag, ' ' ORDER BY ord) FROM pg_temp.due(50, 250, 15) WHERE priority < 10),
          'al1 al2 al3 al4 al5 al6 al7 al8 al9 al10 al11 al12 al13 al14 al15 bl1 bl2 bl3',
          'live rows by priority, then age');
SELECT is((SELECT string_agg(tag, ' ' ORDER BY ord) FROM pg_temp.due(50, 250, 15) WHERE instance = 'a.example' AND priority = 10),
          (SELECT string_agg('ap' || g, ' ' ORDER BY g) FROM generate_series(1, 15) g),
          'paced rows by due time');
SELECT ok((SELECT max(ord) FILTER (WHERE priority < 10) < min(ord) FILTER (WHERE priority = 10) FROM pg_temp.due(50, 250, 15)),
          'live rows come first');
SELECT is((SELECT count(*)::int FROM pg_temp.due(50, 250, 15) WHERE tag IN ('later', 'done', 'gone')), 0,
          'a row not due or not pending is not read');
SELECT is((SELECT string_agg(tag, ' ' ORDER BY ord) FROM pg_temp.due(4, 2, 4)),
          'al1 al2 al3 al4 ap1 ap2',
          'the live and paced rows of a pass are bounded in all; the live ones go to p_live_rows / p_instance_rows instances');

-- Instances down1..n with 20 live rows each, queued hours before the three of ok.example.
DELETE FROM public.federation_delivery_queue;
SELECT pg_temp.row('https://down' || k || '.example/inbox', 5, -interval '1 minute', now() - interval '3 hours' + g * interval '1 minute', 1, 'pending', 'd' || k || '-' || g)
  FROM generate_series(1, 5) k, generate_series(1, 20) g;
SELECT pg_temp.row('https://ok.example/inbox', 5, -interval '1 second', now() - interval '1 minute' + g * interval '1 second', 1, 'pending', 'ok' || g)
  FROM generate_series(1, 3) g;
SELECT is((SELECT string_agg(tag, ' ' ORDER BY ord) FROM pg_temp.due(750, 250, 15) WHERE instance = 'ok.example'), 'ok1 ok2 ok3',
          'the older rows of five other instances leave every retry of a sixth in the pass');

SELECT pg_temp.row('https://down' || k || '.example/inbox', 5, -interval '1 minute', now() - interval '3 hours' + g * interval '1 minute', 1, 'pending', 'd' || k || '-' || g)
  FROM generate_series(6, 60) k, generate_series(1, 20) g;
SELECT is((SELECT count(*) || ' with ' || string_agg(DISTINCT n::text, ', ')
             FROM (SELECT CASE instance WHEN 'ok.example' THEN 15 ELSE count(*) END AS n FROM pg_temp.due(750, 250, 15) GROUP BY instance) t),
          '50 with 15',
          'of 61 instances, a pass takes 50, each with its whole share');
-- A pass leaves out 11 of the 61: one instance misses 20 in a row with probability (11/61)^20, 1e-15.
SELECT ok(EXISTS (SELECT 1 FROM generate_series(0, 19) g,
                         LATERAL public.federation_due_deliveries(now() + g * interval '30 seconds', 750, 250, 15) d
                   WHERE d.activity_data ->> 'id' = 'ok1'),
          'each pass leaves out other ones: the instance with the youngest row has its turn');
-- A URL the pattern does not read is an instance too: the worker marks its rows failed.
DELETE FROM public.federation_delivery_queue;
SELECT pg_temp.row('not a url', 5, -interval '1 second', now(), 1, 'pending', 'bad');
SELECT is((SELECT string_agg(tag, ' ') FROM pg_temp.due(750, 250, 15)), 'bad', 'a row with an unreadable inbox URL is read');

-- ---------------------------------------------------------------------------
-- federation_paced_hold
-- ---------------------------------------------------------------------------
DELETE FROM public.federation_delivery_queue;
-- Batch X: x1..x5 due 2 s apart from a minute ago. Batch Y on the same inbox, and rows queued at
-- the same moment for another inbox, are other batches.
SELECT pg_temp.row('https://h.example/inbox', 10, -interval '1 minute' + g * interval '2 seconds', '2026-12-16 10:00:00+00', 0, 'pending', 'x' || g)
  FROM generate_series(1, 5) g;
SELECT pg_temp.row('https://h.example/inbox', 10, -interval '1 minute' + interval '1 second' + g * interval '2 seconds', '2026-12-16 10:00:05+00', 0, 'pending', 'y' || g)
  FROM generate_series(1, 2) g;
SELECT pg_temp.row('https://other.example/inbox', 10, -interval '1 minute' + g * interval '2 seconds', '2026-12-16 10:00:00+00', 0, 'pending', 'o' || g)
  FROM generate_series(1, 2) g;
-- x1 was delivered; x5 waits past any slot; x2 failed and waits five minutes.
UPDATE public.federation_delivery_queue SET status = 'delivered' WHERE activity_data ->> 'id' = 'x1';
UPDATE public.federation_delivery_queue SET next_attempt_at = now() + interval '1 hour' WHERE activity_data ->> 'id' = 'x5';
UPDATE public.federation_delivery_queue SET attempts = 1, next_attempt_at = now() + interval '5 minutes'
 WHERE activity_data ->> 'id' = 'x2';

CREATE FUNCTION pg_temp.behind_x2(p_tag text) RETURNS interval LANGUAGE sql AS $fn$
  SELECT q.next_attempt_at - x.next_attempt_at
    FROM public.federation_delivery_queue q, public.federation_delivery_queue x
   WHERE q.activity_data ->> 'id' = p_tag AND x.activity_data ->> 'id' = 'x2'
$fn$;
CREATE FUNCTION pg_temp.x2() RETURNS uuid LANGUAGE sql AS $fn$
  SELECT id FROM public.federation_delivery_queue WHERE activity_data ->> 'id' = 'x2'
$fn$;
CREATE TEMP TABLE before_hold AS SELECT activity_data ->> 'id' AS tag, next_attempt_at FROM public.federation_delivery_queue;

SELECT is(public.federation_paced_hold(pg_temp.x2(), 2000), 2, 'two rows of the failed row''s batch are moved');
SELECT is(ARRAY[pg_temp.behind_x2('x3'), pg_temp.behind_x2('x4')], ARRAY[interval '2 seconds', interval '4 seconds'],
          'its untried rows follow its next attempt, 2 s apart, in their order');
SELECT is((SELECT string_agg(b.tag, ' ' ORDER BY b.tag)
             FROM public.federation_delivery_queue q JOIN before_hold b ON b.tag = q.activity_data ->> 'id'
            WHERE q.next_attempt_at <> b.next_attempt_at),
          'x3 x4',
          'a row already later, a delivered one, another batch of the inbox and rows of another inbox stay');
UPDATE public.federation_delivery_queue SET attempts = 2, next_attempt_at = now() + interval '15 minutes'
 WHERE activity_data ->> 'id' = 'x2';
SELECT is(ARRAY[public.federation_paced_hold(pg_temp.x2(), 2000)::text, pg_temp.behind_x2('x3')::text, pg_temp.behind_x2('x4')::text],
          ARRAY['2', '00:00:02', '00:00:04'],
          'failing again, it moves them behind its next attempt again');
SELECT is(public.federation_paced_hold((SELECT id FROM public.federation_delivery_queue WHERE activity_data ->> 'id' = 'x1'), 2000), 0,
          'a row no longer pending moves nothing');

-- ---------------------------------------------------------------------------
-- federation_paced_after
-- ---------------------------------------------------------------------------
SELECT is(public.federation_paced_after('https://h.example/inbox'),
          (SELECT next_attempt_at FROM public.federation_delivery_queue WHERE activity_data ->> 'id' = 'y2'),
          'the inbox''s last untried row outside a batch in retry: X, holding x2 in retry, is left out');
SELECT is(public.federation_paced_after('https://other.example/inbox'),
          (SELECT next_attempt_at FROM public.federation_delivery_queue WHERE activity_data ->> 'id' = 'o2'),
          'another inbox has its own');
-- Rows of the table this transaction read. A nested loop of the batch with itself, the plan of a
-- table analyzed before the batch was queued, reads 300 x 300.
CREATE FUNCTION pg_temp.rows_read() RETURNS bigint LANGUAGE sql VOLATILE AS $fn$
  SELECT coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0)
    FROM pg_stat_xact_user_tables WHERE relid = 'public.federation_delivery_queue'::regclass
$fn$;
SELECT pg_temp.row('https://big.example/inbox', 10, g * interval '2 seconds', '2026-12-16 11:00:00+00', CASE g WHEN 300 THEN 1 ELSE 0 END, 'pending', 'big' || g)
  FROM generate_series(1, 300) g;
SET LOCAL enable_hashjoin = off;
SET LOCAL enable_mergejoin = off;
SET LOCAL enable_material = off;
CREATE TEMP TABLE read_before AS SELECT pg_temp.rows_read() AS n;
SELECT is(public.federation_paced_after('https://big.example/inbox'), NULL::timestamptz, 'none for a batch of 300 in retry');
SELECT cmp_ok(pg_temp.rows_read() - (SELECT n FROM read_before), '<', 2000::bigint, 'read without joining the batch with itself');
RESET enable_hashjoin;
RESET enable_mergejoin;
RESET enable_material;
UPDATE public.federation_delivery_queue SET status = 'delivered' WHERE activity_data ->> 'id' IN ('y1', 'y2');
SELECT is(public.federation_paced_after('https://h.example/inbox'), NULL::timestamptz,
          'none when every untried row belongs to a batch in retry');

SELECT ok(bool_and(has_function_privilege('service_role', f, 'EXECUTE')
                   AND NOT has_function_privilege('authenticated', f, 'EXECUTE')
                   AND NOT has_function_privilege('anon', f, 'EXECUTE')),
          'only the service role executes them')
  FROM unnest(ARRAY['public.federation_due_deliveries(timestamptz, integer, integer, integer)',
                    'public.federation_paced_hold(uuid, integer)',
                    'public.federation_paced_after(text)']) f;

SELECT * FROM finish();
ROLLBACK;
