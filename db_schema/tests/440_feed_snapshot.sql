-- 20261214100003_feed_snapshot.sql: the database clock, the snapshot's xmin and an id taken after
-- the snapshot. The file runs in one transaction: 'next' is that transaction's own id.

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(6);

SELECT ok(has_function_privilege('service_role', 'public.feed_snapshot()', 'EXECUTE')
          AND NOT has_function_privilege('authenticated', 'public.feed_snapshot()', 'EXECUTE')
          AND NOT has_function_privilege('anon', 'public.feed_snapshot()', 'EXECUTE'),
          'feed_snapshot: service_role executes it, no client role does');
SELECT is((SELECT provolatile FROM pg_proc WHERE oid = 'public.feed_snapshot()'::regprocedure), 'v'::"char",
          'volatile: PostgREST calls it in a read-write transaction, where it may take an id');

CREATE TEMP TABLE s440 (snapshot jsonb);
GRANT ALL ON s440 TO service_role;
INSERT INTO s440 VALUES (NULL);

SET LOCAL ROLE service_role;
UPDATE s440 SET snapshot = public.feed_snapshot();
RESET ROLE;

SELECT is((SELECT (snapshot ->> 'now')::timestamptz FROM s440), now(), 'now is the transaction clock');
SELECT ok((SELECT snapshot ->> 'xmin' ~ '^\d+$' AND snapshot ->> 'next' ~ '^\d+$' FROM s440),
          'xmin and next are xid8 in decimal text');
SELECT is((SELECT (snapshot ->> 'next')::xid8 FROM s440), pg_current_xact_id(), 'next is the id the call took');
SELECT ok((SELECT (snapshot ->> 'xmin')::xid8 <= (snapshot ->> 'next')::xid8 FROM s440),
          'xmin is at or before next');

SELECT * FROM finish();
ROLLBACK;
