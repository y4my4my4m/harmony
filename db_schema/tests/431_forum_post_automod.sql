-- AutoMod on forum posts after 20261212100002_forum_post_automod.sql.
--
-- Fixture server_1: alice owns it, bob is a member. Added: members carol, dave, erin and frank;
-- a forum, #mod-log as the alert channel, a webhook on the forum and one on #general. Rules:
-- Words ("forbidden": block, alert, a block message), Slurs ("vile": block, 300 s timeout) and
-- Watch ("watchword": alert). Bots are not exempt.
-- now() is fixed for the transaction: one member per section keeps the events apart.

BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(58);

INSERT INTO auth.users (id, instance_id, aud, role, email) VALUES
  ('f431a000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'carol431@test.local'),
  ('f431a000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'dave431@test.local'),
  ('f431a000-0000-0000-0000-000000000005', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'erin431@test.local'),
  ('f431a000-0000-0000-0000-000000000006', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'frank431@test.local');
INSERT INTO public.profiles (id, auth_user_id, username, display_name, is_local) VALUES
  ('f431b000-0000-0000-0000-000000000003', 'f431a000-0000-0000-0000-000000000003', 'carol431', 'Carol', true),
  ('f431b000-0000-0000-0000-000000000004', 'f431a000-0000-0000-0000-000000000004', 'dave431', 'Dave', true),
  ('f431b000-0000-0000-0000-000000000005', 'f431a000-0000-0000-0000-000000000005', 'erin431', 'Erin', true),
  ('f431b000-0000-0000-0000-000000000006', 'f431a000-0000-0000-0000-000000000006', 'frank431', 'Frank', true);
INSERT INTO public.user_servers (user_id, server_id, status) VALUES
  ('f431b000-0000-0000-0000-000000000003', '55555555-0000-0000-0000-000000000005', 'accepted'),
  ('f431b000-0000-0000-0000-000000000004', '55555555-0000-0000-0000-000000000005', 'accepted'),
  ('f431b000-0000-0000-0000-000000000005', '55555555-0000-0000-0000-000000000005', 'accepted'),
  ('f431b000-0000-0000-0000-000000000006', '55555555-0000-0000-0000-000000000005', 'accepted');

INSERT INTO public.channels (id, server_id, name, type) VALUES
  ('f4310000-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000005', 'help', 15),
  ('f4310000-0000-0000-0000-000000000002', '55555555-0000-0000-0000-000000000005', 'mod-log', 0);

CREATE TEMP TABLE t431 (k text PRIMARY KEY, v jsonb);
GRANT ALL ON t431 TO authenticated, service_role;

CREATE FUNCTION pg_temp.v(p_key text) RETURNS jsonb LANGUAGE sql STABLE AS $fn$
  SELECT v FROM t431 WHERE k = p_key
$fn$;
CREATE FUNCTION pg_temp.h(p_token text) RETURNS text LANGUAGE sql IMMUTABLE AS $fn$
  SELECT encode(extensions.digest(convert_to(p_token, 'UTF8'), 'sha256'), 'hex')
$fn$;
-- Opens a post in the forum and keeps the result under p_key.
CREATE FUNCTION pg_temp.open(p_key text, p_title text, p_message jsonb) RETURNS jsonb LANGUAGE sql AS $fn$
  INSERT INTO t431
  SELECT p_key, public.create_forum_post('f4310000-0000-0000-0000-000000000001', p_title, '{}', p_message)
  RETURNING v
$fn$;
CREATE FUNCTION pg_temp.text(p_text text) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $fn$
  SELECT jsonb_build_object('content', jsonb_build_array(jsonb_build_object('type', 'text', 'text', p_text)))
$fn$;
-- Rows a rename changed.
CREATE FUNCTION pg_temp.rename(p_thread uuid, p_name text) RETURNS integer LANGUAGE plpgsql AS $fn$
DECLARE n integer;
BEGIN
  UPDATE public.threads SET name = p_name WHERE id = p_thread;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $fn$;
CREATE FUNCTION pg_temp.events(p_user uuid, p_rule text) RETURNS TABLE (event_type text, hits integer, actions text[])
LANGUAGE sql STABLE SECURITY DEFINER AS $fn$
  SELECT e.event_type, e.hits, e.actions FROM public.automod_events e
   WHERE e.user_id = p_user AND e.rule_name = p_rule AND e.server_id = '55555555-0000-0000-0000-000000000005'
   ORDER BY e.event_type
$fn$;
GRANT EXECUTE ON FUNCTION pg_temp.v(text), pg_temp.h(text), pg_temp.open(text, text, jsonb), pg_temp.text(text),
                          pg_temp.rename(uuid, text) TO authenticated, service_role;

SELECT tests.authenticate_as('aaaaaaaa-0000-0000-0000-000000000001');
SELECT public.update_server_automod_settings('55555555-0000-0000-0000-000000000005',
    '{"enabled": true, "exempt_bots": false, "alert_channel_id": "f4310000-0000-0000-0000-000000000002"}'::jsonb) IS NOT NULL;
SELECT public.upsert_server_automod_rule('55555555-0000-0000-0000-000000000005',
    '{"name": "Words", "rule_type": "keyword", "config": {"keywords": ["forbidden"]},
      "actions": {"block": true, "alert": true, "block_message": "Keep it clean."}}'::jsonb) IS NOT NULL;
SELECT public.upsert_server_automod_rule('55555555-0000-0000-0000-000000000005',
    '{"name": "Slurs", "rule_type": "keyword", "config": {"keywords": ["vile"]},
      "actions": {"block": true, "alert": false, "timeout_seconds": 300}}'::jsonb) IS NOT NULL;
SELECT public.upsert_server_automod_rule('55555555-0000-0000-0000-000000000005',
    '{"name": "Watch", "rule_type": "keyword", "config": {"keywords": ["watchword"]},
      "actions": {"block": false, "alert": true}}'::jsonb) IS NOT NULL;
INSERT INTO t431 SELECT 'forum-hook', public.create_channel_webhook('f4310000-0000-0000-0000-000000000001', 'Tracker');
INSERT INTO t431 SELECT 'text-hook', public.create_channel_webhook('66666666-0000-0000-0000-000000000006', 'Feed');
SELECT tests.clear_authentication();

-- ---------------------------------------------------------------------------
-- A blocked starter, array response
-- ---------------------------------------------------------------------------

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT lives_ok(
    $q$SELECT pg_temp.open('blocked', 'Export help', pg_temp.text('this is forbidden'))$q$,
    'a blocked starter raises nothing');
SELECT is(pg_temp.v('blocked') -> 'thread_id', 'null'::jsonb, 'and opens no post');
SELECT is(
    (pg_temp.v('blocked') #>> '{blocked,rule_type}') || '/' || (pg_temp.v('blocked') #>> '{blocked,message}'),
    'keyword/Keep it clean.', 'the result carries the block notice');
SELECT tests.clear_authentication();

SELECT is(
    (SELECT count(*)::int FROM public.threads WHERE channel_id = 'f4310000-0000-0000-0000-000000000001'),
    0, 'no thread stays');
SELECT is(
    (SELECT count(*)::int FROM public.messages WHERE channel_id = 'f4310000-0000-0000-0000-000000000001'),
    0, 'no notice and no starter stay');
SELECT results_eq(
    $q$SELECT * FROM pg_temp.events('22222222-0000-0000-0000-000000000002', 'Words')$q$,
    $q$VALUES ('message'::text, 1, ARRAY['alert', 'block'])$q$,
    'the block is recorded as a blocked channel message is');
SELECT is(
    (SELECT channel_id::text || ' ' || (message_id IS NULL)::text || ' ' || content_excerpt
       FROM public.automod_events
      WHERE user_id = '22222222-0000-0000-0000-000000000002' AND rule_name = 'Words'),
    E'f4310000-0000-0000-0000-000000000001 true Export help\nthis is forbidden',
    'the event names the forum, no message, and the title ahead of the starter');
SELECT is(
    (SELECT count(*)::int FROM public.messages
      WHERE channel_id = 'f4310000-0000-0000-0000-000000000002' AND is_system AND user_id IS NULL
        AND metadata ->> 'type' = 'automod_alert'
        AND metadata #>> '{automod,user_id}' = '22222222-0000-0000-0000-000000000002'),
    1, 'moderators get one alert');

-- ---------------------------------------------------------------------------
-- The client's call shape: Accept of .single(), a rule with a timeout
-- ---------------------------------------------------------------------------

SELECT set_config('request.headers', '{"accept":"application/vnd.pgrst.object+json"}', true);
SELECT tests.authenticate_as('f431a000-0000-0000-0000-000000000003');
SELECT lives_ok(
    $q$SELECT pg_temp.open('single', 'Weekly thread', pg_temp.text('a vile thing'))$q$,
    'a blocked starter raises nothing under a singular Accept');
SELECT is(pg_temp.v('single') -> 'thread_id', 'null'::jsonb, 'and opens no post');
SELECT ok((pg_temp.v('single') #>> '{blocked,timeout_until}')::timestamptz > now(),
          'the notice carries the timeout');
SELECT throws_like(
    $q$SELECT pg_temp.open('timed-out', 'Second try', pg_temp.text('clean'))$q$,
    'MEMBER_TIMED_OUT:%', 'the timeout holds for the next post');
SELECT tests.clear_authentication();

SELECT results_eq(
    $q$SELECT * FROM pg_temp.events('f431b000-0000-0000-0000-000000000003', 'Slurs')$q$,
    $q$VALUES ('message'::text, 1, ARRAY['block', 'timeout'])$q$,
    'the event is recorded');
SELECT is(
    (SELECT source || ' ' || (until > now())::text FROM public.server_member_timeouts
      WHERE server_id = '55555555-0000-0000-0000-000000000005' AND user_id = 'f431b000-0000-0000-0000-000000000003'),
    'automod true', 'the timeout is stored');
SELECT is(
    (SELECT count(*)::int FROM public.threads WHERE channel_id = 'f4310000-0000-0000-0000-000000000001'),
    0, 'no thread stays');

-- The Accept decides again once create_forum_post returns.
SELECT is(COALESCE(current_setting('harmony.automod_noted', true), '')
          || COALESCE(current_setting('harmony.forum_starter', true), ''),
          '', 'the settings of a blocked post are cleared');
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT throws_like(
    $q$INSERT INTO public.messages (channel_id, user_id, content)
       VALUES ('66666666-0000-0000-0000-000000000006', '22222222-0000-0000-0000-000000000002',
               '[{"type": "text", "text": "forbidden"}]')$q$,
    'AUTOMOD_BLOCKED%', 'a singular channel insert is still answered with an error');
SELECT tests.clear_authentication();
SELECT set_config('request.headers', '{}', true);

-- ---------------------------------------------------------------------------
-- The title
-- ---------------------------------------------------------------------------

SELECT tests.authenticate_as('f431a000-0000-0000-0000-000000000004');
SELECT is(pg_temp.open('title', 'A forbidden title', pg_temp.text('nothing wrong here')) -> 'thread_id',
          'null'::jsonb, 'a title carries what a message may not: blocked');
SELECT tests.clear_authentication();
SELECT is(
    (SELECT content_excerpt FROM public.automod_events
      WHERE user_id = 'f431b000-0000-0000-0000-000000000004' AND rule_name = 'Words'),
    E'A forbidden title\nnothing wrong here', 'the event shows the title');

-- An encrypted starter is unreadable; its title is judged alone.
SELECT tests.authenticate_as('f431a000-0000-0000-0000-000000000005');
SELECT is(pg_temp.open('sealed', 'Vile title', '{"encrypted": true, "content": [{"type": "text", "text": "ciphertext"}],
                         "encryption_metadata": {"algorithm": "megolm"}}'::jsonb) -> 'thread_id',
          'null'::jsonb, 'the title of a post with an encrypted starter is judged');
SELECT tests.clear_authentication();
SELECT is(
    (SELECT content_excerpt FROM public.automod_events
      WHERE user_id = 'f431b000-0000-0000-0000-000000000005' AND rule_name = 'Slurs'),
    'Vile title', 'and the event shows the title only');
DELETE FROM public.server_member_timeouts WHERE user_id = 'f431b000-0000-0000-0000-000000000005';

-- ---------------------------------------------------------------------------
-- Posts that pass
-- ---------------------------------------------------------------------------

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT lives_ok(
    $q$SELECT pg_temp.open('post', 'How do I export?', pg_temp.text('Where is the export button'))$q$,
    'a clean post opens');
SELECT tests.clear_authentication();
SELECT is(
    (SELECT t.name || ' ' || t.message_count::text FROM public.threads t
      WHERE t.id = (pg_temp.v('post') ->> 'thread_id')::uuid),
    'How do I export? 1', 'with its title and starter');
SELECT is(pg_temp.v('post') #>> '{message,content,0,text}', 'Where is the export button',
          'the stored starter does not carry the title');
SELECT is(COALESCE(current_setting('harmony.automod_noted', true), '')
          || COALESCE(current_setting('harmony.forum_starter', true), ''),
          '', 'the settings of an opened post are cleared');

SELECT tests.authenticate_as('f431a000-0000-0000-0000-000000000005');
SELECT ok((pg_temp.open('flagged', 'The watchword today', pg_temp.text('fine')) ->> 'thread_id') IS NOT NULL,
          'a title matching an alert-only rule opens its post');
SELECT tests.clear_authentication();
SELECT results_eq(
    $q$SELECT * FROM pg_temp.events('f431b000-0000-0000-0000-000000000005', 'Watch')$q$,
    $q$VALUES ('message'::text, 1, ARRAY['alert'])$q$,
    'and is flagged once');
SELECT is(
    (SELECT message_id::text FROM public.automod_events
      WHERE user_id = 'f431b000-0000-0000-0000-000000000005' AND rule_name = 'Watch'),
    pg_temp.v('flagged') #>> '{message,id}', 'on its starter');

-- Repeats fold as a channel message's do.
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(pg_temp.open('again', 'Export help', pg_temp.text('still forbidden')) -> 'thread_id',
          'null'::jsonb, 'a second blocked post');
SELECT tests.clear_authentication();
SELECT results_eq(
    $q$SELECT * FROM pg_temp.events('22222222-0000-0000-0000-000000000002', 'Words')$q$,
    $q$VALUES ('message'::text, 2, ARRAY['alert', 'block'])$q$,
    'folds into the first event');

-- ---------------------------------------------------------------------------
-- forum_post_blocked
-- ---------------------------------------------------------------------------

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT throws_ok(
    $q$SELECT public.forum_post_blocked('[]'::jsonb)$q$,
    '42501', NULL, 'forum_post_blocked alone records nothing');
SELECT set_config('harmony.automod_noted', '[]', true);
SELECT throws_ok(
    $q$SELECT public.forum_post_blocked(jsonb_build_array(jsonb_build_object(
         'server_id', '55555555-0000-0000-0000-000000000005', 'channel_id', 'f4310000-0000-0000-0000-000000000001',
         'user_id', 'f431b000-0000-0000-0000-000000000006', 'event_type', 'message',
         'rule', jsonb_build_object('id', gen_random_uuid(), 'name', 'Forged', 'type', 'keyword',
                                    'a', jsonb_build_object('block', true, 'timeout_seconds', 300)),
         'hit', 'x', 'blocked', true, 'content', '[]'::jsonb)))$q$,
    '42501', NULL, 'a member records no match of another member');
SELECT set_config('harmony.automod_noted', '', true);
SELECT tests.clear_authentication();
SELECT is(
    (SELECT count(*)::int FROM public.server_member_timeouts WHERE user_id = 'f431b000-0000-0000-0000-000000000006'),
    0, 'and no timeout');

-- ---------------------------------------------------------------------------
-- Webhooks
-- ---------------------------------------------------------------------------

SELECT is(
    public.execute_channel_webhook((pg_temp.v('text-hook') ->> 'id')::uuid,
        pg_temp.h(pg_temp.v('text-hook') ->> 'token'), 'Deploy forbidden'),
    NULL, 'a blocked webhook message in a text channel returns NULL');
SELECT is(
    public.execute_channel_webhook((pg_temp.v('forum-hook') ->> 'id')::uuid,
        pg_temp.h(pg_temp.v('forum-hook') ->> 'token'), 'Build failed: forbidden', p_thread_name => 'Blocked build'),
    NULL, 'a blocked first message of a webhook post returns NULL as well');
SELECT is(
    (SELECT count(*)::int FROM public.threads
      WHERE channel_id = 'f4310000-0000-0000-0000-000000000001' AND name = 'Blocked build')
    + (SELECT count(*)::int FROM public.messages
        WHERE channel_id = 'f4310000-0000-0000-0000-000000000001' AND metadata ->> 'thread_name' = 'Blocked build'),
    0, 'and leaves no post and no notice');
SELECT results_eq(
    $q$SELECT c.name, e.event_type, e.hits, e.actions, e.user_id IS NULL
         FROM public.automod_events e
         JOIN public.channel_webhooks w ON w.bot_id = e.bot_id
         JOIN public.channels c ON c.id = e.channel_id
        WHERE e.rule_name = 'Words' AND w.id IN ((pg_temp.v('text-hook') ->> 'id')::uuid,
                                                 (pg_temp.v('forum-hook') ->> 'id')::uuid)
        ORDER BY c.name$q$,
    $q$VALUES ('general'::text, 'message'::text, 1, ARRAY['alert', 'block'], true),
              ('help'::text, 'message'::text, 1, ARRAY['alert', 'block'], true)$q$,
    'both blocks are recorded alike');
SELECT is(COALESCE(current_setting('harmony.automod_noted', true), ''), '',
          'the setting of a blocked webhook post is cleared');
SELECT lives_ok(
    $q$INSERT INTO t431 SELECT 'hook-post', public.execute_channel_webhook((pg_temp.v('forum-hook') ->> 'id')::uuid,
         pg_temp.h(pg_temp.v('forum-hook') ->> 'token'), 'Build 42 passed', p_thread_name => 'Build 42')$q$,
    'a clean webhook post opens');
SELECT is(
    (SELECT name FROM public.threads WHERE id = (pg_temp.v('hook-post') ->> 'thread_id')::uuid),
    'Build 42', 'with its title');
SELECT is(COALESCE(current_setting('harmony.automod_noted', true), ''), '',
          'the setting of an opened webhook post is cleared');

-- ---------------------------------------------------------------------------
-- Renames
-- ---------------------------------------------------------------------------

SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(pg_temp.rename((pg_temp.v('post') ->> 'thread_id')::uuid, 'A forbidden name'), 1,
          'a blocked rename of a post returns its row');
SELECT is(
    (SELECT name FROM public.threads WHERE id = (pg_temp.v('post') ->> 'thread_id')::uuid),
    'How do I export?', 'with the name it had');
-- ThreadService.updateThread sends this Accept: zero rows would roll the record back.
SELECT set_config('request.headers', '{"accept":"application/vnd.pgrst.object+json"}', true);
SELECT is(pg_temp.rename((pg_temp.v('post') ->> 'thread_id')::uuid, 'Another forbidden name'), 1,
          'and under a singular Accept as well');
SELECT set_config('request.headers', '{}', true);
SELECT is(pg_temp.rename((pg_temp.v('post') ->> 'thread_id')::uuid, 'How do I export a file?'), 1,
          'a clean rename passes');
INSERT INTO t431 SELECT 'side', to_jsonb(public.create_channel_thread('66666666-0000-0000-0000-000000000006', 'Side talk'));
SELECT is(pg_temp.rename((pg_temp.v('side') #>> '{}')::uuid, 'forbidden talk'), 1,
          'a thread of a text channel meets the same rule');
SELECT tests.clear_authentication();

SELECT is(
    (SELECT array_agg(name ORDER BY name) FROM public.threads
      WHERE id IN ((pg_temp.v('post') ->> 'thread_id')::uuid, (pg_temp.v('side') #>> '{}')::uuid)),
    ARRAY['How do I export a file?', 'Side talk'], 'both threads keep the names that passed');
SELECT results_eq(
    $q$SELECT * FROM pg_temp.events('22222222-0000-0000-0000-000000000002', 'Words')$q$,
    $q$VALUES ('edit'::text, 3, ARRAY['alert', 'block']), ('message'::text, 2, ARRAY['alert', 'block'])$q$,
    'blocked renames are recorded as blocked edits');
SELECT is(
    (SELECT content_excerpt || ' ' || (message_id IS NULL)::text FROM public.automod_events
      WHERE user_id = '22222222-0000-0000-0000-000000000002' AND rule_name = 'Words' AND event_type = 'edit'),
    'forbidden talk true', 'with the refused name');
SELECT is(COALESCE(current_setting('harmony.automod_noted', true), ''), '',
          'the setting of a judged rename is cleared');

SET LOCAL ROLE service_role;
INSERT INTO t431 SELECT 'backend-rename', to_jsonb(pg_temp.rename((pg_temp.v('post') ->> 'thread_id')::uuid,
                                                                  'forbidden by the backend'));
RESET ROLE;
SELECT is(pg_temp.v('backend-rename'), '1'::jsonb, 'a rename that is not a client''s, naming no actor, is not judged');

-- federation-backend names the remote actor of a write on a server hosted here.
SELECT set_config('request.headers', '{"x-harmony-actor":"f431b000-0000-0000-0000-000000000006"}', true);
SET LOCAL ROLE service_role;
INSERT INTO t431 SELECT 'actor-blocked', to_jsonb(pg_temp.rename((pg_temp.v('post') ->> 'thread_id')::uuid,
                                                                 'forbidden from afar'));
INSERT INTO t431 SELECT 'actor-clean', to_jsonb(pg_temp.rename((pg_temp.v('side') #>> '{}')::uuid, 'Talk elsewhere'));
RESET ROLE;
SELECT set_config('request.headers', '{}', true);
SELECT is(
    (SELECT array_agg(name ORDER BY name) FROM public.threads
      WHERE id IN ((pg_temp.v('post') ->> 'thread_id')::uuid, (pg_temp.v('side') #>> '{}')::uuid)),
    ARRAY['forbidden by the backend', 'Talk elsewhere'],
    'a rename the backend makes for a named actor is judged as that actor''s: blocked, the name stays');
SELECT results_eq(
    $q$SELECT * FROM pg_temp.events('f431b000-0000-0000-0000-000000000006', 'Words')$q$,
    $q$VALUES ('edit'::text, 1, ARRAY['alert', 'block'])$q$,
    'and recorded as that actor''s blocked edit');
SELECT is(pg_temp.v('actor-blocked'), '1'::jsonb, 'the blocked write still returns its row');

-- ---------------------------------------------------------------------------
-- Slow mode and the message rate
-- ---------------------------------------------------------------------------

UPDATE public.channels SET slowmode_seconds = 60 WHERE id = 'f4310000-0000-0000-0000-000000000001';
SELECT tests.authenticate_as('bbbbbbbb-0000-0000-0000-000000000002');
SELECT throws_like(
    $q$SELECT pg_temp.open('slow', 'Too soon', pg_temp.text('second post'))$q$,
    'SLOWMODE_ACTIVE:%', 'a post within the forum''s slow mode is refused');
SELECT tests.clear_authentication();
SELECT is(
    (SELECT count(*)::int FROM public.threads
      WHERE channel_id = 'f4310000-0000-0000-0000-000000000001' AND name = 'Too soon'),
    0, 'and leaves no post');
UPDATE public.channels SET slowmode_seconds = 0 WHERE id = 'f4310000-0000-0000-0000-000000000001';

UPDATE public.instance_config SET config_value = config_value || '{"account_messages_per_minute": 1}'
 WHERE config_key = 'antispam';
SELECT tests.authenticate_as('f431a000-0000-0000-0000-000000000006');
SELECT ok((pg_temp.open('rate-1', 'First', pg_temp.text('one')) ->> 'thread_id') IS NOT NULL,
          'a post counts as a message of the account');
SELECT throws_like(
    $q$SELECT pg_temp.open('rate-2', 'Second', pg_temp.text('two'))$q$,
    'ANTISPAM_RATE_LIMITED:%', 'and the next within the minute is refused');
SELECT tests.clear_authentication();

SELECT * FROM finish();
ROLLBACK;
