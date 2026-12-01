-- An invite pass is spent when the account is made, not when the registration policy reads it.
--
-- signup_registration_refusal (20261126500001) deleted the pass of an invited address before
-- signup_limits_check ran; GoTrue commits the hook's transaction whatever it answers, so a sign-up the
-- limits refused lost its pass.
--
--   signup_registration_refusal   as 20261126500001_signup_methods.sql; a valid pass admits an email
--                                 or phone sign-up and stays.
--   before_user_created_hook      as 20261126500001_signup_methods.sql; once the limits let the sign-up
--                                 through, the pass of its address (email and phone sign-ups) is
--                                 deleted. A failed delete refuses with 503, as a failing policy does.
--
-- Converges by state: rerunning changes nothing.

BEGIN;

SET LOCAL lock_timeout = '3s';

-- NULL when the registration policy allows the sign-up; otherwise the hook's refusal. Writes nothing.
CREATE OR REPLACE FUNCTION public.signup_registration_refusal(event jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_provider text := coalesce(nullif(btrim(event #>> '{user,app_metadata,provider}'), ''), 'email');
    v_email text := lower(nullif(btrim(event #>> '{user,email}'), ''));
    v_domain text;
    v_policy text;
    v_entry jsonb;
    v_mode text;
    CLOSED CONSTANT text := 'This instance is not taking new accounts.';
    INVITE_ONLY CONSTANT text := 'This instance takes new accounts by invitation only. Ask its admin for one.';
    OTHER_DOMAIN CONSTANT text := 'New accounts through this sign-in are limited to some email domains, and this address is not at one of them.';
    UNVERIFIED CONSTANT text := 'New accounts through this sign-in need an email address the sign-in provider has verified.';
BEGIN
    SELECT lower(btrim(ic.config_value #>> '{}')) INTO v_policy
      FROM public.instance_config ic
     WHERE ic.config_key = 'registration_policy';

    IF v_provider IN ('email', 'phone') THEN
        IF v_policy IS NULL OR v_policy = 'open' THEN
            RETURN NULL;
        END IF;
        -- before_user_created_hook spends the pass once the limits pass too.
        IF v_email IS NOT NULL
           AND EXISTS (SELECT 1 FROM public.signup_invite_passes p WHERE p.email = v_email AND p.expires_at > now()) THEN
            RETURN NULL;
        END IF;
        RETURN jsonb_build_object('error', jsonb_build_object('http_code', 403,
            'message', CASE WHEN v_policy = 'invite' THEN INVITE_ONLY ELSE CLOSED END));
    END IF;

    SELECT ic.config_value -> v_provider INTO v_entry
      FROM public.instance_config ic
     WHERE ic.config_key = 'signup_providers' AND jsonb_typeof(ic.config_value) = 'object';
    v_mode := CASE WHEN jsonb_typeof(v_entry) = 'object' THEN lower(btrim(v_entry ->> 'mode')) END;

    IF v_mode = 'open' THEN
        RETURN NULL;
    END IF;

    IF v_mode = 'domains' THEN
        IF v_email IS NULL OR coalesce(event #>> '{user,user_metadata,email_verified}', '') <> 'true' THEN
            RETURN jsonb_build_object('error', jsonb_build_object('http_code', 403, 'message', UNVERIFIED));
        END IF;
        v_domain := substring(v_email from '@([^@]+)$');
        IF EXISTS (
            SELECT 1
              FROM jsonb_array_elements_text(
                       CASE WHEN jsonb_typeof(v_entry -> 'domains') = 'array' THEN v_entry -> 'domains' ELSE '[]'::jsonb END) AS d(raw)
             CROSS JOIN LATERAL (SELECT lower(btrim(ltrim(btrim(d.raw), '@'))) AS name) n
             WHERE n.name <> ''
               AND (v_domain = n.name OR right(v_domain, char_length(n.name) + 1) = '.' || n.name))
        THEN
            RETURN NULL;
        END IF;
        RETURN jsonb_build_object('error', jsonb_build_object('http_code', 403, 'message', OTHER_DOMAIN));
    END IF;

    IF v_policy IS NULL OR v_policy = 'open' THEN
        RETURN NULL;
    END IF;
    RETURN jsonb_build_object('error', jsonb_build_object('http_code', 403,
        'message', CASE WHEN v_policy = 'invite' THEN INVITE_ONLY ELSE CLOSED END));
END;
$$;

REVOKE ALL ON FUNCTION public.signup_registration_refusal(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- GoTrue's before-user-created hook (GOTRUE_HOOK_BEFORE_USER_CREATED_URI). The registration policy
-- refuses on its own failure; the limits allow on theirs (signup_limits_check).
CREATE OR REPLACE FUNCTION public.before_user_created_hook(event jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_refusal jsonb;
    v_result jsonb;
BEGIN
    BEGIN
        v_refusal := public.signup_registration_refusal(event);
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'before_user_created_hook: registration: %', SQLERRM;
        RETURN jsonb_build_object('error', jsonb_build_object('http_code', 503,
            'message', 'Sign-up is unavailable right now. Try again later.'));
    END;
    IF v_refusal IS NOT NULL THEN
        RETURN v_refusal;
    END IF;
    v_result := public.signup_limits_check(event);
    IF v_result ? 'error' THEN
        RETURN v_result;
    END IF;
    IF coalesce(nullif(btrim(event #>> '{user,app_metadata,provider}'), ''), 'email') IN ('email', 'phone') THEN
        BEGIN
            DELETE FROM public.signup_invite_passes p
             WHERE p.email = lower(nullif(btrim(event #>> '{user,email}'), ''));
        EXCEPTION WHEN OTHERS THEN
            RAISE WARNING 'before_user_created_hook: invite pass: %', SQLERRM;
            RETURN jsonb_build_object('error', jsonb_build_object('http_code', 503,
                'message', 'Sign-up is unavailable right now. Try again later.'));
        END;
    END IF;
    RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.before_user_created_hook(jsonb) FROM PUBLIC, anon, authenticated, service_role;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_auth_admin') THEN
        GRANT EXECUTE ON FUNCTION public.before_user_created_hook(jsonb) TO supabase_auth_admin;
    END IF;
END;
$$;

COMMIT;
