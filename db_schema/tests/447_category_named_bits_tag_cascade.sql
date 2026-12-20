-- set_category_permissions (20261214100001): the harmony-permission-bits preference names bits 0
-- to 32 at most; an owner, who skips assert_grantable_bits, stores no bit above 32 through it.
-- trigger_federate_thread (20261214200001): skipped under harmony.forum_tag_cascade.
--
-- Fixture server_1: alice owns it. Added: role d4470000…0101, category …e1. SEND_MESSAGES 4096,
-- bit 33 8589934592.
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(3);

CREATE FUNCTION pg_temp.masks(p_category uuid, p_role uuid) RETURNS text LANGUAGE sql STABLE AS $fn$
  SELECT COALESCE((SELECT o.allow_permissions || '/' || o.deny_permissions
                     FROM public.channel_category_permission_overrides o
                    WHERE o.category_id = p_category AND o.role_id = p_role), 'none')
$fn$;

INSERT INTO public.server_roles (id, server_id, name, position, permissions) VALUES
  ('d4470000-0000-0000-0000-000000000101', '55555555-0000-0000-0000-000000000005', 'Wide447', 2, 0);
INSERT INTO public.channel_categories (id, server_id, name, "order") VALUES
  ('d4470000-0000-0000-0000-0000000000e1', '55555555-0000-0000-0000-000000000005', 'Wide 447', 31);

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT set_config('request.headers', '{"prefer": "harmony-permission-bits=17179869183"}', true) IS NOT NULL;
SELECT public.set_category_permissions('d4470000-0000-0000-0000-0000000000e1', '[
  {"target_type": "role", "role_id": "d4470000-0000-0000-0000-000000000101", "allow_permissions": "8589938688", "deny_permissions": "0"}
]'::jsonb) IS NOT NULL;
SELECT set_config('request.headers', '', true) IS NOT NULL;
SELECT tests.clear_authentication();

SELECT is(pg_temp.masks('d4470000-0000-0000-0000-0000000000e1', 'd4470000-0000-0000-0000-000000000101'), '4096/0',
          'a preference naming bit 33 stores no bit above 32 in a template, from the owner too');

SELECT ok(pg_get_triggerdef(t.oid) LIKE '%WHEN ((current_setting(''harmony.forum_tag_cascade''::text, true) IS DISTINCT FROM ''on''::text))%',
          'trigger_federate_thread is skipped under harmony.forum_tag_cascade')
  FROM pg_trigger t
 WHERE t.tgrelid = 'public.threads'::regclass AND t.tgname = 'trigger_federate_thread';

SELECT is((SELECT count(*)::int FROM pg_trigger t
            WHERE t.tgrelid = 'public.threads'::regclass AND NOT t.tgisinternal
              AND t.tgfoid = 'public.trigger_queue_thread_federation'::regproc),
          1, 'one trigger runs trigger_queue_thread_federation');

SELECT * FROM finish();
ROLLBACK;
