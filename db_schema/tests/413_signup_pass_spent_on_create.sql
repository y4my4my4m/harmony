-- 20261201200004_signup_pass_spent_on_create.sql: an invite pass is spent when the hook lets the
-- account through, and survives a refusal of the limits. 203.0.113.0/24 is a documentation range and
-- counts as public; 10.0.0.0/8 is the instance's own call.
BEGIN;
SET LOCAL search_path = tests, public;
SELECT plan(13);

CREATE FUNCTION pg_temp.ev(email text, provider text DEFAULT 'email', ip text DEFAULT '203.0.113.5')
RETURNS jsonb LANGUAGE sql AS $fn$
  SELECT jsonb_build_object(
    'metadata', jsonb_build_object('uuid', gen_random_uuid(), 'time', now(), 'name', 'before-user-created', 'ip_address', ip),
    'user', jsonb_build_object('email', email, 'app_metadata', jsonb_build_object('provider', provider)))
$fn$;
CREATE FUNCTION pg_temp.hook(email text, provider text DEFAULT 'email', ip text DEFAULT '203.0.113.5')
RETURNS jsonb LANGUAGE sql AS $fn$ SELECT public.before_user_created_hook(pg_temp.ev(email, provider, ip)) $fn$;
CREATE FUNCTION pg_temp.passes(email text) RETURNS integer LANGUAGE sql AS $fn$
  SELECT count(*)::integer FROM public.signup_invite_passes p WHERE p.email = $1
$fn$;

DELETE FROM public.signup_invite_passes;
DELETE FROM public.instance_config WHERE config_key = 'registration_policy';
INSERT INTO public.instance_config (config_key, config_value) VALUES ('registration_policy', '"invite"');
UPDATE public.instance_config SET config_value = 'true'::jsonb WHERE config_key = 'signup_limits_enabled';
UPDATE public.instance_config SET config_value = '["203.0.113.0/24"]'::jsonb WHERE config_key = 'signup_blocked_networks';

SELECT public.signup_invite_pass('invited413@example.org');
SELECT is(public.signup_registration_refusal(pg_temp.ev('invited413@example.org')), NULL, 'the policy admits the invited address');
SELECT is(pg_temp.passes('invited413@example.org'), 1, 'reading the pass does not spend it');

SELECT is(pg_temp.hook('invited413@example.org') #>> '{error,message}',
  'Sign-ups from this network are not available on this instance. Ask this instance''s admin for an invitation.',
  'the limits refuse the sign-up from a blocked network');
SELECT is(pg_temp.passes('invited413@example.org'), 1, 'the pass survives the refusal');

SELECT is(pg_temp.hook('invited413@example.org', 'discord'), jsonb_build_object('error', jsonb_build_object('http_code', 403,
    'message', 'This instance takes new accounts by invitation only. Ask its admin for one.')),
  'a provider sign-up of the address is refused');
SELECT is(pg_temp.passes('invited413@example.org'), 1, 'and spends nothing');

UPDATE public.instance_config SET config_value = '[]'::jsonb WHERE config_key = 'signup_blocked_networks';
SELECT is(pg_temp.hook('invited413@example.org'), '{}'::jsonb, 'from an allowed network the invited address passes');
SELECT is(pg_temp.passes('invited413@example.org'), 0, 'which spends the pass');
SELECT is(pg_temp.hook('invited413@example.org') #>> '{error,http_code}', '403', 'a second sign-up is refused');

SELECT public.signup_invite_pass('admin413@example.org');
SELECT is(pg_temp.hook('admin413@example.org', 'email', '10.0.0.5'), '{}'::jsonb, 'the instance''s own invite passes');
SELECT is(pg_temp.passes('admin413@example.org'), 0, 'and spends its pass');

UPDATE public.instance_config SET config_value = '"open"'::jsonb WHERE config_key = 'registration_policy';
SELECT public.signup_invite_pass('open413@example.org');
SELECT is(pg_temp.hook('open413@example.org'), '{}'::jsonb, 'with registration open, an email sign-up passes');
SELECT is(pg_temp.passes('open413@example.org'), 0, 'and spends a pass left for its address');

SELECT * FROM finish();
ROLLBACK;
