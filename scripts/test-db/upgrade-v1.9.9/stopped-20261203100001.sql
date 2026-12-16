-- After 20261203100001's first transaction, before its policies (scripts/check-upgrade.sh): a
-- client's thread delete and AutoMod behave as v1.9.9's. t1 is locked, its creator p2 holds no role
-- and p1 wrote a reply in it. Then a slowed autovacuum holds auth.audit_log_entries, a table every
-- policy statement locks, while the update goes on; at-20261203100001.sql ends it.
\set ON_ERROR_STOP 1

BEGIN;
SET session_replication_role = replica;
DELETE FROM public.user_roles WHERE user_id = '10000000-0000-4000-8000-000000000002';
UPDATE public.threads SET locked = true WHERE id = '70000000-0000-4000-8000-000000000001';
SET session_replication_role = origin;

SELECT set_config('request.jwt.claim.sub', 'a0000000-0000-4000-8000-000000000001', true),
       set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true) \g /dev/null
SELECT public.update_server_automod_settings('20000000-0000-4000-8000-000000000001', '{"enabled": true}') \g /dev/null
SELECT public.upsert_server_automod_rule('20000000-0000-4000-8000-000000000001',
    '{"name": "Words", "rule_type": "keyword", "config": {"keywords": ["forbidden"]}, "actions": {"block": true, "alert": false}}') \g /dev/null

SELECT set_config('request.jwt.claim.sub', 'a0000000-0000-4000-8000-000000000002', true),
       set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000002","role":"authenticated"}', true) \g /dev/null
SET LOCAL ROLE authenticated;
INSERT INTO public.messages (channel_id, thread_id, user_id, content) VALUES
  ('50000000-0000-4000-8000-000000000001', '70000000-0000-4000-8000-000000000001',
   '10000000-0000-4000-8000-000000000002', '[{"type":"text","text":"a forbidden word"}]');
DELETE FROM public.threads WHERE id = '70000000-0000-4000-8000-000000000001';
RESET ROLE;

DO $$
DECLARE
    v_left text;
BEGIN
    IF EXISTS (SELECT 1 FROM public.threads WHERE id = '70000000-0000-4000-8000-000000000001') THEN
        RAISE EXCEPTION 'the creator''s delete of t1 was refused';
    END IF;
    SELECT string_agg(content -> 0 ->> 'text', ', ' ORDER BY created_at) INTO v_left
      FROM public.messages
     WHERE channel_id = '50000000-0000-4000-8000-000000000001' AND thread_id IS NULL AND content -> 0 ->> 'text' <> 'parent';
    IF v_left IS DISTINCT FROM 'first reply, second reply' THEN
        RAISE WARNING 'messages left of t1, deleted by its creator: %; v1.9.9 leaves "first reply, second reply" and AutoMod blocks the third', COALESCE(v_left, 'none');
    END IF;
END;
$$;
ROLLBACK;

INSERT INTO auth.audit_log_entries (id, payload, created_at)
SELECT gen_random_uuid(), '{}', now() FROM generate_series(1, 60000);
DELETE FROM auth.audit_log_entries;
ALTER TABLE auth.audit_log_entries SET (autovacuum_vacuum_threshold = 1, autovacuum_vacuum_scale_factor = 0,
                                        autovacuum_vacuum_cost_delay = 100, autovacuum_vacuum_cost_limit = 1);
ALTER SYSTEM SET autovacuum_naptime = '1s';
SELECT pg_reload_conf() \g /dev/null
-- Autovacuum sees the deleted rows once this session has reported them.
SELECT pg_stat_force_next_flush() \g /dev/null

DO $$
BEGIN
    FOR i IN 1 .. 300 LOOP
        IF EXISTS (SELECT 1 FROM pg_locks WHERE relation = 'auth.audit_log_entries'::regclass
                                            AND mode = 'ShareUpdateExclusiveLock' AND granted) THEN
            RETURN;
        END IF;
        PERFORM pg_sleep(0.1);
    END LOOP;
    RAISE EXCEPTION 'no autovacuum of auth.audit_log_entries within 30 s';
END;
$$;
