-- 20261205200001_presence_platforms.sql: presence_sweep reads presence_state's rule for every
-- row at once, and publishes the same profiles a presence_state call per row reads as stale.
--
-- 512 profiles, every mix of
--   chosen status     1 to 4
--   show_mobile       on, off
--   devices           none (or one silent for 151 s), web active, web idle, phone active,
--                     phone idle, phone active and desktop idle, phone and web active,
--                     phone and desktop idle beside a web silent for 151 s
--   published state   what presence_state reads, or one of seven others

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(7);

DELETE FROM public.presence_devices;
DELETE FROM public.user_presence;
DELETE FROM realtime.messages;

INSERT INTO public.profiles (id, username, display_name, is_local, presence_show_mobile)
SELECT ('f4420000-0000-0000-0000-' || lpad(i::text, 12, '0'))::uuid, 'sweep442x' || i, 'Sweep ' || i, true, i % 2 = 0
  FROM generate_series(0, 511) i;

INSERT INTO public.user_presence (profile_id, status, published_at)
SELECT ('f4420000-0000-0000-0000-' || lpad(i::text, 12, '0'))::uuid, (1 + (i / 2) % 4)::smallint,
       now() - interval '1 minute'
  FROM generate_series(0, 511) i;

-- Device set k = (i / 8) % 8: (device, platform, idle, seconds since the last heartbeat).
INSERT INTO public.presence_devices (profile_id, device_id, is_mobile, platform, idle, last_seen_at)
SELECT ('f4420000-0000-0000-0000-' || lpad(i::text, 12, '0'))::uuid, d.device, d.platform = 'mobile', d.platform, d.idle,
       now() - make_interval(secs => d.age)
  FROM generate_series(0, 511) i
  JOIN (VALUES (0, 'gone', 'mobile', false, 151),
               (1, 'web', 'web', false, 10),
               (2, 'web', 'web', true, 10),
               (3, 'phone', 'mobile', false, 10),
               (4, 'phone', 'mobile', true, 10),
               (5, 'phone', 'mobile', false, 10), (5, 'desk', 'desktop', true, 10),
               (6, 'phone', 'mobile', false, 10), (6, 'web', 'web', false, 10),
               (7, 'phone', 'mobile', true, 10), (7, 'desk', 'desktop', true, 10), (7, 'gone', 'web', false, 151))
       AS d(k, device, platform, idle, age)
    ON d.k = (i / 8) % 8 AND (d.k <> 0 OR (i / 64) % 2 = 1);

-- Published state p = (i / 64) % 8: 0 is what presence_state reads.
UPDATE public.user_presence up
   SET published_status = s.status, published_mobile = s.mobile, online = s.online
  FROM (SELECT u.profile_id, x.* FROM public.user_presence u
         CROSS JOIN LATERAL public.presence_state(u.profile_id) x) s
 WHERE s.profile_id = up.profile_id
   AND (right(up.profile_id::text, 12)::int / 64) % 8 = 0;
UPDATE public.user_presence up
   SET published_status = v.status, published_mobile = v.mobile, online = v.online
  FROM (VALUES (1, 0, false, false), (2, 1, false, true), (3, 1, true, true), (4, 2, false, true),
               (5, 3, false, true), (6, 0, false, true), (7, 2, true, false)) AS v(p, status, mobile, online)
 WHERE (right(up.profile_id::text, 12)::int / 64) % 8 = v.p;

CREATE TEMP TABLE stale AS
SELECT up.profile_id
  FROM public.user_presence up
 CROSS JOIN LATERAL public.presence_state(up.profile_id) s
 WHERE up.published_status <> s.status OR up.published_mobile <> s.mobile OR up.online <> s.online;
CREATE TEMP TABLE fresh AS
SELECT up.* FROM public.user_presence up WHERE up.profile_id NOT IN (SELECT profile_id FROM stale);

SELECT ok((SELECT count(*) FROM stale) BETWEEN 100 AND 500, 'the fixtures hold stale and fresh profiles');
SELECT is((SELECT array_agg(state ORDER BY state COLLATE "C") FROM (
              SELECT DISTINCT CASE WHEN s.mobile THEN 'phone'
                                   WHEN s.self_mobile AND up.status = 1 THEN 'phone off'
                                   WHEN s.status = 2 AND up.status = 1 THEN 'idle'
                                   ELSE s.status::text END AS state
                FROM public.user_presence up CROSS JOIN LATERAL public.presence_state(up.profile_id) s) t),
          ARRAY['0', '1', '2', '3', 'idle', 'phone', 'phone off'],
          'every state presence_state reads is among them');

SELECT is(public.presence_sweep(), (SELECT count(*)::integer FROM stale),
          'the sweep publishes as many profiles as presence_state reads as stale');
SELECT is_empty($q$
    SELECT up.profile_id
      FROM public.user_presence up
     CROSS JOIN LATERAL public.presence_state(up.profile_id) s
     WHERE up.published_status <> s.status OR up.published_mobile <> s.mobile OR up.online <> s.online
$q$, 'and leaves none stale');
SELECT is_empty($q$
    SELECT * FROM fresh EXCEPT SELECT up.* FROM public.user_presence up
$q$, 'the fresh ones untouched');
SELECT is((SELECT count(*)::integer FROM public.presence_devices WHERE device_id = 'gone'), 0,
          'devices silent for 150 s are gone');
SELECT is(public.presence_sweep(), 0, 'a second sweep finds nothing');

SELECT * FROM finish();
ROLLBACK;
