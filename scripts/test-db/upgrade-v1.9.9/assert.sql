-- The rows of seed.sql as the migrations leave them (scripts/check-upgrade.sh). Raises with every
-- difference. psql variable phase: 'update' after the update, 'replay' after the newer migrations
-- ran a second time, p1 having chosen away in between (before-replay.sql).
\set ON_ERROR_STOP 1
SELECT set_config('upgrade.phase', :'phase', false) \g /dev/null

DO $$
DECLARE
    b32 CONSTANT bigint := 1::bigint << 32;
    v_phase text := current_setting('upgrade.phase');
    v_bad text[] := '{}';
    v_row record;
BEGIN
    -- Roles: MANAGE_CHANNELS gains MANAGE_THREADS on a server hosted here; a bit 32 without
    -- MANAGE_CHANNELS goes everywhere.
    FOR v_row IN
        SELECT e.id, e.want, r.permissions AS got
          FROM (VALUES
                ('30000000-0000-4000-8000-000000000001'::uuid, 3343872258::bigint),
                ('30000000-0000-4000-8000-000000000002', 2199023255551),
                ('30000000-0000-4000-8000-000000000003', 4 | 8192 | 2 | 1024 | b32),
                ('30000000-0000-4000-8000-000000000004', 2 | 4096),
                ('30000000-0000-4000-8000-000000000005', 0),
                ('30000000-0000-4000-8000-000000000006', 4 | 2 | (1::bigint << 40) | b32),
                ('30000000-0000-4000-8000-000000000007', NULL),
                ('30000000-0000-4000-8000-000000000008', 4 | b32),
                ('30000000-0000-4000-8000-000000000011', 3343872258),
                ('30000000-0000-4000-8000-000000000013', 4 | 2),
                ('30000000-0000-4000-8000-000000000014', 2)) e(id, want)
          LEFT JOIN public.server_roles r ON r.id = e.id
         WHERE r.permissions IS DISTINCT FROM e.want
    LOOP
        v_bad := v_bad || format('role %s permissions %s, want %s', v_row.id, v_row.got, v_row.want);
    END LOOP;

    -- Role colours: hex, as css_color_hex reads them.
    FOR v_row IN
        SELECT e.id, e.want, r.color AS got
          FROM (VALUES ('30000000-0000-4000-8000-000000000021'::uuid, '#ff0000'),
                       ('30000000-0000-4000-8000-000000000022', '#ff0000'),
                       ('30000000-0000-4000-8000-000000000023', '#ff0000'),
                       ('30000000-0000-4000-8000-000000000024', '#ff0000'),
                       ('30000000-0000-4000-8000-000000000025', NULL),
                       ('30000000-0000-4000-8000-000000000026', '#0000ff80'),
                       ('30000000-0000-4000-8000-000000000027', '#0F0')) e(id, want)
          LEFT JOIN public.server_roles r ON r.id = e.id
         WHERE r.id IS NULL OR r.color IS DISTINCT FROM e.want
    LOOP
        v_bad := v_bad || format('role %s colour %s, want %s', v_row.id, v_row.got, COALESCE(v_row.want, 'none'));
    END LOOP;

    -- Overrides: a row holding bit 32 alone grants and denies nothing without it and goes, in a
    -- template and in a channel; MANAGE_CHANNELS takes bit 32 in the same mask.
    FOR v_row IN
        SELECT * FROM (
            SELECT 'category' AS tbl, x.k, x.want, (SELECT array_agg(t.allow_permissions || '/' || t.deny_permissions)
                                         FROM public.channel_category_permission_overrides t
                                        WHERE t.category_id = x.scope AND t.role_id IS NOT DISTINCT FROM x.role_id
                                          AND t.user_id IS NOT DISTINCT FROM x.user_id) AS got
              FROM (VALUES
                    ('c1 Mod', '40000000-0000-4000-8000-000000000001'::uuid, '30000000-0000-4000-8000-000000000003'::uuid, NULL::uuid, (20 | b32) || '/0'),
                    ('c1 Only32', '40000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000005', NULL, NULL),
                    ('c2 Helper', '40000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000004', NULL, NULL),
                    ('c2 everyone', '40000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000001', NULL, '0/' || (4 | b32)),
                    ('c2 member', '40000000-0000-4000-8000-000000000002', NULL, '10000000-0000-4000-8000-000000000002', '2048/0')
                   ) x(k, scope, role_id, user_id, want)
            UNION ALL
            SELECT 'channel', x.k, x.want, (SELECT array_agg(COALESCE(o.allow_permissions, 0) || '/' || COALESCE(o.deny_permissions, 0))
                                FROM public.channel_permission_overrides o
                               WHERE o.channel_id = x.scope AND o.role_id IS NOT DISTINCT FROM x.role_id
                                 AND o.user_id IS NOT DISTINCT FROM x.user_id)
              FROM (VALUES
                    ('ch1 Mod', '50000000-0000-4000-8000-000000000001'::uuid, '30000000-0000-4000-8000-000000000003'::uuid, NULL::uuid, (20 | b32) || '/0'),
                    ('ch1 Only32', '50000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000005', NULL, NULL),
                    ('ch3 Mod', '50000000-0000-4000-8000-000000000003', '30000000-0000-4000-8000-000000000003', NULL, (20 | b32) || '/0'),
                    ('ch3 Only32', '50000000-0000-4000-8000-000000000003', '30000000-0000-4000-8000-000000000005', NULL, NULL),
                    ('ch2 Helper', '50000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000004', NULL, NULL),
                    ('ch2 everyone', '50000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000001', NULL, '0/' || (4 | b32)),
                    ('ch2 member', '50000000-0000-4000-8000-000000000002', NULL, '10000000-0000-4000-8000-000000000002', '2048/0'),
                    ('ch4 Helper', '50000000-0000-4000-8000-000000000004', '30000000-0000-4000-8000-000000000004', NULL, '2048/0'),
                    ('ch4 Only32', '50000000-0000-4000-8000-000000000004', '30000000-0000-4000-8000-000000000005', NULL, NULL),
                    ('ch4 Mod', '50000000-0000-4000-8000-000000000004', '30000000-0000-4000-8000-000000000003', NULL, (4 | b32) || '/0'),
                    ('ch4 Nullp', '50000000-0000-4000-8000-000000000004', '30000000-0000-4000-8000-000000000007', NULL, '0/0'),
                    ('ch5 Mod', '50000000-0000-4000-8000-000000000005', '30000000-0000-4000-8000-000000000013', NULL, (4 | b32) || '/0'),
                    ('ch5 Helper', '50000000-0000-4000-8000-000000000005', '30000000-0000-4000-8000-000000000014', NULL, NULL)
                   ) x(k, scope, role_id, user_id, want)) c
         WHERE c.got IS DISTINCT FROM CASE WHEN c.want IS NULL THEN NULL ELSE ARRAY[c.want] END
    LOOP
        v_bad := v_bad || format('%s override %s: %s, want %s', v_row.tbl, v_row.k, v_row.got, COALESCE(v_row.want, 'none'));
    END LOOP;

    FOR v_row IN
        SELECT c.name FROM public.channels c
         WHERE c.id IN ('50000000-0000-4000-8000-000000000001', '50000000-0000-4000-8000-000000000002',
                        '50000000-0000-4000-8000-000000000003')
           AND public.channel_permissions_synced(c.id) IS NOT TRUE
    LOOP
        v_bad := v_bad || format('channel %s no longer follows its category', v_row.name);
    END LOOP;

    -- Presence: a stored 2 becomes online once; an away chosen after the update stays.
    FOR v_row IN
        SELECT e.id, e.want, p.status AS got
          FROM (VALUES ('10000000-0000-4000-8000-000000000001'::uuid, CASE WHEN v_phase = 'replay' THEN 2 ELSE 1 END),
                       ('10000000-0000-4000-8000-000000000002', 1),
                       ('10000000-0000-4000-8000-000000000003', 3)) e(id, want)
          LEFT JOIN public.user_presence p ON p.profile_id = e.id
         WHERE p.status IS DISTINCT FROM e.want::smallint
    LOOP
        v_bad := v_bad || format('presence %s status %s, want %s', v_row.id, v_row.got, v_row.want);
    END LOOP;
    IF (SELECT platform FROM public.presence_devices WHERE device_id = 'phone-1') IS DISTINCT FROM 'mobile' THEN
        v_bad := v_bad || 'presence device phone-1 is not mobile'::text;
    END IF;

    -- Threads keep their state; a NULL duration stays NULL.
    IF NOT EXISTS (SELECT 1 FROM public.threads
                    WHERE id = '70000000-0000-4000-8000-000000000001' AND auto_archive_duration IS NULL
                      AND archived IS NOT TRUE AND applied_tags = '{}' AND NOT pinned AND NOT auto_archived) THEN
        v_bad := v_bad || 'thread t1 changed'::text;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.threads
                    WHERE id = '70000000-0000-4000-8000-000000000002' AND archived AND NOT auto_archived) THEN
        v_bad := v_bad || 'thread t2 is no longer closed by a person'::text;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.threads WHERE id = '70000000-0000-4000-8000-000000000003' AND locked) THEN
        v_bad := v_bad || 'thread t3 is no longer locked'::text;
    END IF;
    IF (SELECT count(*) FROM public.messages WHERE thread_id IS NOT NULL) <> 3 THEN
        v_bad := v_bad || format('%s thread replies, want 3', (SELECT count(*) FROM public.messages WHERE thread_id IS NOT NULL));
    END IF;
    IF EXISTS (SELECT 1 FROM public.forum_settings) OR EXISTS (SELECT 1 FROM public.forum_post_search) THEN
        v_bad := v_bad || 'forum rows on a server without forums'::text;
    END IF;

    IF (SELECT users_local_new_24h FROM public.admin_instance_stats WHERE id) IS DISTINCT FROM 2::bigint THEN
        v_bad := v_bad || format('admin_instance_stats.users_local_new_24h %s, want 2',
                                 (SELECT users_local_new_24h FROM public.admin_instance_stats WHERE id));
    END IF;

    IF cardinality(v_bad) > 0 THEN
        RAISE EXCEPTION E'%: %', v_phase, array_to_string(v_bad, E'\n  ');
    END IF;
END;
$$;
