-- Server templates carry forums.
--
-- A channel of type 15 carries
--   "forum": {sort, layout, require_tag, default_reaction, tags: [{name, emoji, moderated}]}
-- sort activity|creation, layout list|gallery; default_reaction and tag emoji are unicode, at
-- most 64 characters without whitespace, or null: a template holds no custom emoji, so a forum
-- setting or tag naming one exports none. At most 20 tags, names 1 to 20 characters, no two
-- alike ignoring case. require_tag holds only with tags. The guidelines are the channel's
-- description. Absent fields take forum_settings' defaults; channels of other types carry
-- forum null.
--
-- Permission masks: permissions, and an override's allow and deny, hold bits 0 to 31, which every
-- version reads. permissions_high, allow_high and deny_high hold the bits from 32 up, in place
-- (MANAGE_THREADS is 4294967296). A version before 1.9.10 reads none of the three and refuses a
-- mask with a bit from 32 up. A mask without its _high field, as exported before 1.9.10, carries
-- MANAGE_THREADS (bit 32) where it carries MANAGE_CHANNELS (bit 2), as 20261203100001 granted it
-- to stored masks. Bits of a _high field this instance does not name are dropped.
--
-- server_template_mask: a mask with its _high field merged in.
-- server_template_canonical: as 20261011000001_server_templates.sql, with type 15, forum and the
--   _high fields.
-- export_server_template: as 20261027500001_staff_out_of_server_rpcs.sql, with forums and the
--   _high fields.
-- create_server_from_template: as 20261030700001_channel_names_create_options_instance_branding.sql,
--   writing a forum's settings and tags.
--
-- Converges by state: rerunning changes nothing.

BEGIN;

SET LOCAL lock_timeout = '3s';

CREATE OR REPLACE FUNCTION public.server_template_mask(p_object jsonb, p_key text, p_path text)
RETURNS bigint
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    v_bits bigint := public.server_template_bits(p_object -> p_key, p_path || '.' || p_key);
    v_high jsonb := p_object -> (p_key || '_high');
    v numeric;
BEGIN
    IF v_high IS NULL OR jsonb_typeof(v_high) = 'null' THEN
        RETURN v_bits | ((v_bits & 4) << 30);
    END IF;
    IF jsonb_typeof(v_high) = 'number'
       OR (jsonb_typeof(v_high) = 'string' AND (v_high #>> '{}') ~ '^[0-9]{1,19}$') THEN
        v := (v_high #>> '{}')::numeric;
        IF v = trunc(v) AND v BETWEEN 0 AND 9223372036854775807 THEN
            RETURN v_bits | (v::bigint & ~((1::bigint << 32) - 1)
                                       & ((1::bigint << array_length(public.permission_bit_names(), 1)) - 1));
        END IF;
    END IF;
    RAISE EXCEPTION 'TEMPLATE_INVALID: %.%_high is a permission mask', p_path, p_key USING ERRCODE = '22023';
END;
$$;

CREATE OR REPLACE FUNCTION public.server_template_canonical(p_template jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    v_kinds jsonb := '{}'::jsonb;
    v_types jsonb := '{}'::jsonb;
    v_admin_ref text;
    v_default_ref text;
    v_server jsonb;
    v_item jsonb;
    v_sub jsonb;
    v_idx integer;
    v_sidx integer;
    v_path text;
    v_ref text;
    v_target text;
    v_color text;
    v_default boolean;
    v_admin boolean;
    v_seen jsonb;
    v_overrides jsonb;
    v_rules jsonb := '[]'::jsonb;
    v_roles jsonb := '[]'::jsonb;
    v_categories jsonb := '[]'::jsonb;
    v_channels jsonb := '[]'::jsonb;
    v_refs jsonb;
    v_exempt jsonb;
    v_settings jsonb;
    v_invite jsonb;
    v_text text;
    v_welcome jsonb;
    v_automod jsonb;
    v_automod_rules jsonb := '[]'::jsonb;
    v_forum jsonb;
    v_tags jsonb;
    v_names text[];
    v_emoji text;
BEGIN
    IF p_template IS NULL OR jsonb_typeof(p_template) <> 'object' THEN
        RAISE EXCEPTION 'TEMPLATE_INVALID: a template is a JSON object' USING ERRCODE = '22023';
    END IF;
    IF octet_length(p_template::text) > 2000000 THEN
        RAISE EXCEPTION 'TEMPLATE_INVALID: a template is at most 2 MB' USING ERRCODE = '22023';
    END IF;
    IF p_template -> 'format' IS DISTINCT FROM '"harmony.server-template"'::jsonb THEN
        RAISE EXCEPTION 'TEMPLATE_INVALID: not a Harmony server template' USING ERRCODE = '22023';
    END IF;
    IF p_template -> 'version' IS DISTINCT FROM '1'::jsonb THEN
        RAISE EXCEPTION 'TEMPLATE_VERSION: template version % is not supported', p_template -> 'version'
            USING ERRCODE = '22023';
    END IF;

    -- Server ---------------------------------------------------------------
    v_server := COALESCE(public.server_template_json(p_template -> 'server', 'server', 'object', NULL), '{}'::jsonb);
    FOR v_item, v_idx IN
        SELECT e.value, e.ordinality - 1
          FROM jsonb_array_elements(COALESCE(
                   public.server_template_json(v_server -> 'rules', 'server.rules', 'array', 25), '[]'::jsonb))
               WITH ORDINALITY e
    LOOP
        v_rules := v_rules || to_jsonb(public.server_template_text(v_item, format('server.rules[%s]', v_idx), 500, true));
    END LOOP;

    -- Roles ----------------------------------------------------------------
    FOR v_item, v_idx IN
        SELECT e.value, e.ordinality - 1
          FROM jsonb_array_elements(COALESCE(
                   public.server_template_json(p_template -> 'roles', 'roles', 'array', 250), '[]'::jsonb))
               WITH ORDINALITY e
    LOOP
        v_path := format('roles[%s]', v_idx);
        IF jsonb_typeof(v_item) <> 'object' THEN
            RAISE EXCEPTION 'TEMPLATE_INVALID: % is an object', v_path USING ERRCODE = '22023';
        END IF;
        v_ref := public.server_template_ref(v_item -> 'ref', v_path || '.ref');
        IF v_kinds ? v_ref THEN
            RAISE EXCEPTION 'TEMPLATE_INVALID: ref "%" is used more than once', v_ref USING ERRCODE = '22023';
        END IF;
        v_kinds := v_kinds || jsonb_build_object(v_ref, 'role');

        v_default := public.server_template_bool(v_item -> 'is_default', v_path || '.is_default', false);
        v_admin := public.server_template_bool(v_item -> 'is_admin', v_path || '.is_admin', false);
        IF v_default AND v_admin THEN
            RAISE EXCEPTION 'TEMPLATE_INVALID: % is not both @everyone and the Admin role', v_path USING ERRCODE = '22023';
        END IF;
        IF v_default THEN
            IF v_default_ref IS NOT NULL THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: only one role is @everyone' USING ERRCODE = '22023';
            END IF;
            v_default_ref := v_ref;
        END IF;
        IF v_admin THEN
            IF v_admin_ref IS NOT NULL THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: only one role is the Admin role' USING ERRCODE = '22023';
            END IF;
            v_admin_ref := v_ref;
        END IF;

        v_color := public.server_template_text(v_item -> 'color', v_path || '.color', 9, false);
        IF v_color IS NOT NULL AND v_color !~ '^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$' THEN
            RAISE EXCEPTION 'TEMPLATE_INVALID: %.color is a hex color', v_path USING ERRCODE = '22023';
        END IF;

        v_roles := v_roles || jsonb_build_array(jsonb_build_object(
            'ref', v_ref,
            'name', public.server_template_text(v_item -> 'name', v_path || '.name', 100, true),
            'color', v_color,
            'position', public.server_template_int(v_item -> 'position', v_path || '.position', 0, -2147483647, 2147483647),
            'permissions', public.server_template_mask(v_item, 'permissions', v_path)::text,
            'is_default', v_default,
            'is_admin', v_admin,
            'mentionable', public.server_template_bool(v_item -> 'mentionable', v_path || '.mentionable', true),
            'hoist', public.server_template_bool(v_item -> 'hoist', v_path || '.hoist', false),
            'unicode_emoji', public.server_template_text(v_item -> 'unicode_emoji', v_path || '.unicode_emoji', 64, false)));
    END LOOP;

    -- Categories -----------------------------------------------------------
    FOR v_item, v_idx IN
        SELECT e.value, e.ordinality - 1
          FROM jsonb_array_elements(COALESCE(
                   public.server_template_json(p_template -> 'categories', 'categories', 'array', 25), '[]'::jsonb))
               WITH ORDINALITY e
    LOOP
        v_path := format('categories[%s]', v_idx);
        IF jsonb_typeof(v_item) <> 'object' THEN
            RAISE EXCEPTION 'TEMPLATE_INVALID: % is an object', v_path USING ERRCODE = '22023';
        END IF;
        v_ref := public.server_template_ref(v_item -> 'ref', v_path || '.ref');
        IF v_kinds ? v_ref THEN
            RAISE EXCEPTION 'TEMPLATE_INVALID: ref "%" is used more than once', v_ref USING ERRCODE = '22023';
        END IF;
        v_kinds := v_kinds || jsonb_build_object(v_ref, 'category');
        v_categories := v_categories || jsonb_build_array(jsonb_build_object(
            'ref', v_ref,
            'name', public.server_template_text(v_item -> 'name', v_path || '.name', 100, true),
            'order', public.server_template_int(v_item -> 'order', v_path || '.order', 0, -2147483647, 2147483647)));
    END LOOP;

    -- Channels -------------------------------------------------------------
    FOR v_item, v_idx IN
        SELECT e.value, e.ordinality - 1
          FROM jsonb_array_elements(COALESCE(
                   public.server_template_json(p_template -> 'channels', 'channels', 'array', 100), '[]'::jsonb))
               WITH ORDINALITY e
    LOOP
        v_path := format('channels[%s]', v_idx);
        IF jsonb_typeof(v_item) <> 'object' THEN
            RAISE EXCEPTION 'TEMPLATE_INVALID: % is an object', v_path USING ERRCODE = '22023';
        END IF;
        v_ref := public.server_template_ref(v_item -> 'ref', v_path || '.ref');
        IF v_kinds ? v_ref THEN
            RAISE EXCEPTION 'TEMPLATE_INVALID: ref "%" is used more than once', v_ref USING ERRCODE = '22023';
        END IF;
        v_kinds := v_kinds || jsonb_build_object(v_ref, 'channel');
        v_types := v_types || jsonb_build_object(v_ref,
            public.server_template_int(v_item -> 'type', v_path || '.type', 0, 0, 15));
        IF (v_types ->> v_ref)::integer NOT IN (0, 1, 15) THEN
            RAISE EXCEPTION 'TEMPLATE_INVALID: %.type is 0, 1 or 15', v_path USING ERRCODE = '22023';
        END IF;

        v_target := NULL;
        IF jsonb_typeof(v_item -> 'category') IS DISTINCT FROM 'null' AND v_item ? 'category' THEN
            v_target := public.server_template_ref(v_item -> 'category', v_path || '.category');
            IF v_kinds ->> v_target IS DISTINCT FROM 'category' THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: %.category "%" names no category', v_path, v_target
                    USING ERRCODE = '22023';
            END IF;
        END IF;

        v_overrides := '[]'::jsonb;
        v_seen := '{}'::jsonb;
        FOR v_sub, v_sidx IN
            SELECT e.value, e.ordinality - 1
              FROM jsonb_array_elements(COALESCE(
                       public.server_template_json(v_item -> 'overrides', v_path || '.overrides', 'array', 250), '[]'::jsonb))
                   WITH ORDINALITY e
        LOOP
            IF jsonb_typeof(v_sub) <> 'object' THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: %.overrides[%] is an object', v_path, v_sidx USING ERRCODE = '22023';
            END IF;
            v_ref := public.server_template_ref(v_sub -> 'role', format('%s.overrides[%s].role', v_path, v_sidx));
            IF v_kinds ->> v_ref IS DISTINCT FROM 'role' THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: %.overrides[%].role "%" names no role', v_path, v_sidx, v_ref
                    USING ERRCODE = '22023';
            END IF;
            IF v_seen ? v_ref THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: % has more than one override for role "%"', v_path, v_ref
                    USING ERRCODE = '22023';
            END IF;
            v_seen := v_seen || jsonb_build_object(v_ref, true);
            v_overrides := v_overrides || jsonb_build_array(jsonb_build_object(
                'role', v_ref,
                'allow', public.server_template_mask(v_sub, 'allow', format('%s.overrides[%s]', v_path, v_sidx))::text,
                'deny', public.server_template_mask(v_sub, 'deny', format('%s.overrides[%s]', v_path, v_sidx))::text));
        END LOOP;

        -- A forum's settings and tags; custom emoji are not part of a template.
        v_forum := NULL;
        IF v_types ->> (v_item ->> 'ref') = '15' THEN
            v_forum := COALESCE(public.server_template_json(v_item -> 'forum', v_path || '.forum', 'object', NULL), '{}'::jsonb);
            v_tags := '[]'::jsonb;
            v_names := '{}';
            FOR v_sub, v_sidx IN
                SELECT e.value, e.ordinality - 1
                  FROM jsonb_array_elements(COALESCE(
                           public.server_template_json(v_forum -> 'tags', v_path || '.forum.tags', 'array', 20), '[]'::jsonb))
                       WITH ORDINALITY e
            LOOP
                IF jsonb_typeof(v_sub) <> 'object' THEN
                    RAISE EXCEPTION 'TEMPLATE_INVALID: %.forum.tags[%] is an object', v_path, v_sidx USING ERRCODE = '22023';
                END IF;
                v_text := public.sanitize_profile_string(
                    public.server_template_text(v_sub -> 'name', format('%s.forum.tags[%s].name', v_path, v_sidx), 20, true),
                    20, false);
                IF lower(v_text) = ANY (v_names) THEN
                    RAISE EXCEPTION 'TEMPLATE_INVALID: %.forum.tags has two tags named "%"', v_path, v_text
                        USING ERRCODE = '22023';
                END IF;
                v_names := v_names || lower(v_text);
                v_emoji := public.server_template_text(v_sub -> 'emoji', format('%s.forum.tags[%s].emoji', v_path, v_sidx), 64, false);
                IF v_emoji IS NOT NULL AND (v_emoji = '' OR v_emoji ~ '\s') THEN
                    RAISE EXCEPTION 'TEMPLATE_INVALID: %.forum.tags[%].emoji is one emoji', v_path, v_sidx USING ERRCODE = '22023';
                END IF;
                v_tags := v_tags || jsonb_build_array(jsonb_build_object(
                    'name', v_text,
                    'emoji', v_emoji,
                    'moderated', public.server_template_bool(v_sub -> 'moderated',
                                                             format('%s.forum.tags[%s].moderated', v_path, v_sidx), false)));
            END LOOP;
            v_emoji := public.server_template_text(v_forum -> 'default_reaction', v_path || '.forum.default_reaction', 64, false);
            IF v_emoji IS NOT NULL AND (v_emoji = '' OR v_emoji ~ '\s') THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: %.forum.default_reaction is one emoji', v_path USING ERRCODE = '22023';
            END IF;
            v_forum := jsonb_build_object(
                'sort', COALESCE(public.server_template_text(v_forum -> 'sort', v_path || '.forum.sort', 16, false), 'activity'),
                'layout', COALESCE(public.server_template_text(v_forum -> 'layout', v_path || '.forum.layout', 16, false), 'list'),
                'require_tag', public.server_template_bool(v_forum -> 'require_tag', v_path || '.forum.require_tag', false)
                               AND jsonb_array_length(v_tags) > 0,
                'default_reaction', v_emoji,
                'tags', v_tags);
            IF v_forum ->> 'sort' NOT IN ('activity', 'creation') THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: %.forum.sort is activity or creation', v_path USING ERRCODE = '22023';
            END IF;
            IF v_forum ->> 'layout' NOT IN ('list', 'gallery') THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: %.forum.layout is list or gallery', v_path USING ERRCODE = '22023';
            END IF;
        END IF;

        v_channels := v_channels || jsonb_build_array(jsonb_build_object(
            'ref', v_item ->> 'ref',
            'name', public.server_template_text(v_item -> 'name', v_path || '.name', 100, true),
            'description', public.server_template_text(v_item -> 'description', v_path || '.description', 1024, false),
            'type', v_types -> (v_item ->> 'ref'),
            'order', public.server_template_int(v_item -> 'order', v_path || '.order', 0, -2147483647, 2147483647),
            'slowmode_seconds', public.server_template_int(v_item -> 'slowmode_seconds', v_path || '.slowmode_seconds', 0, 0, 21600),
            'category', v_target,
            'private', public.server_template_bool(v_item -> 'private', v_path || '.private', false),
            'overrides', v_overrides,
            'forum', v_forum));
    END LOOP;

    -- Settings -------------------------------------------------------------
    v_settings := public.server_template_json(p_template -> 'settings', 'settings', 'object', NULL);
    IF v_settings IS NOT NULL THEN
        v_target := NULL;
        IF jsonb_typeof(v_settings -> 'default_role') IS DISTINCT FROM 'null' AND v_settings ? 'default_role' THEN
            v_target := public.server_template_ref(v_settings -> 'default_role', 'settings.default_role');
            IF v_kinds ->> v_target IS DISTINCT FROM 'role' THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: settings.default_role "%" names no role', v_target USING ERRCODE = '22023';
            END IF;
            IF v_target = v_admin_ref THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: the Admin role is not the default role' USING ERRCODE = '22023';
            END IF;
        END IF;

        v_ref := NULL;
        IF jsonb_typeof(v_settings -> 'system_channel') IS DISTINCT FROM 'null' AND v_settings ? 'system_channel' THEN
            v_ref := public.server_template_ref(v_settings -> 'system_channel', 'settings.system_channel');
            IF v_types -> v_ref IS DISTINCT FROM '0'::jsonb THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: settings.system_channel "%" names no text channel', v_ref
                    USING ERRCODE = '22023';
            END IF;
        END IF;

        v_text := COALESCE(public.server_template_text(v_settings -> 'default_message_notifications',
                                                       'settings.default_message_notifications', 16, false), 'mentions');
        IF v_text NOT IN ('all', 'mentions', 'none') THEN
            RAISE EXCEPTION 'TEMPLATE_INVALID: settings.default_message_notifications is all, mentions or none'
                USING ERRCODE = '22023';
        END IF;

        v_invite := COALESCE(public.server_template_json(v_settings -> 'invite_permissions',
                                                         'settings.invite_permissions', 'object', NULL), '{}'::jsonb);
        v_refs := '[]'::jsonb;
        FOR v_sub, v_sidx IN
            SELECT e.value, e.ordinality - 1
              FROM jsonb_array_elements(COALESCE(
                       public.server_template_json(v_invite -> 'allowed_roles', 'settings.invite_permissions.allowed_roles',
                                                   'array', 250), '[]'::jsonb))
                   WITH ORDINALITY e
        LOOP
            v_path := format('settings.invite_permissions.allowed_roles[%s]', v_sidx);
            IF v_kinds ->> public.server_template_ref(v_sub, v_path) IS DISTINCT FROM 'role' THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: % names no role', v_path USING ERRCODE = '22023';
            END IF;
            v_refs := v_refs || jsonb_build_array(v_sub);
        END LOOP;

        v_settings := jsonb_build_object(
            'default_role', v_target,
            'system_channel', v_ref,
            'system_messages_enabled', public.server_template_bool(v_settings -> 'system_messages_enabled',
                                                                   'settings.system_messages_enabled', true),
            'newcomer_alerts', public.server_template_bool(v_settings -> 'newcomer_alerts', 'settings.newcomer_alerts', NULL),
            'default_message_notifications', v_text,
            'invite_permissions', jsonb_build_object(
                'who_can_create', COALESCE(public.server_template_text(v_invite -> 'who_can_create',
                                           'settings.invite_permissions.who_can_create', 16, false), 'everyone'),
                'allowed_roles', v_refs,
                'default_expiration', public.server_template_int(v_invite -> 'default_expiration',
                                      'settings.invite_permissions.default_expiration', 1440, 0, 525600),
                'max_expiration', public.server_template_int(v_invite -> 'max_expiration',
                                  'settings.invite_permissions.max_expiration', 0, 0, 525600),
                'allow_temporary', public.server_template_bool(v_invite -> 'allow_temporary',
                                   'settings.invite_permissions.allow_temporary', true),
                'max_uses_limit', public.server_template_int(v_invite -> 'max_uses_limit',
                                  'settings.invite_permissions.max_uses_limit', 0, 0, 1000000)));
        IF v_settings #>> '{invite_permissions,who_can_create}' NOT IN ('everyone', 'roles', 'administrators') THEN
            RAISE EXCEPTION 'TEMPLATE_INVALID: settings.invite_permissions.who_can_create is everyone, roles or administrators'
                USING ERRCODE = '22023';
        END IF;
    END IF;

    -- Welcome screen -------------------------------------------------------
    v_welcome := public.server_template_json(p_template -> 'welcome', 'welcome', 'object', NULL);
    IF v_welcome IS NOT NULL THEN
        v_welcome := jsonb_build_object(
            'enabled', public.server_template_bool(v_welcome -> 'enabled', 'welcome.enabled', false),
            'message', COALESCE(public.server_template_text(v_welcome -> 'message', 'welcome.message', 2000, false), ''),
            'rules', COALESCE(public.server_template_json(v_welcome -> 'rules', 'welcome.rules', 'array', 20), '[]'::jsonb),
            'require_acceptance', public.server_template_bool(v_welcome -> 'require_acceptance',
                                                              'welcome.require_acceptance', false));
    END IF;

    -- AutoMod --------------------------------------------------------------
    v_automod := public.server_template_json(p_template -> 'automod', 'automod', 'object', NULL);
    IF v_automod IS NOT NULL THEN
        v_ref := NULL;
        IF jsonb_typeof(v_automod -> 'alert_channel') IS DISTINCT FROM 'null' AND v_automod ? 'alert_channel' THEN
            v_ref := public.server_template_ref(v_automod -> 'alert_channel', 'automod.alert_channel');
            IF v_types -> v_ref IS DISTINCT FROM '0'::jsonb THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: automod.alert_channel "%" names no text channel', v_ref
                    USING ERRCODE = '22023';
            END IF;
        END IF;

        FOR v_item, v_idx IN
            SELECT e.value, e.ordinality - 1
              FROM jsonb_array_elements(COALESCE(
                       public.server_template_json(v_automod -> 'rules', 'automod.rules', 'array', 25), '[]'::jsonb))
                   WITH ORDINALITY e
        LOOP
            v_path := format('automod.rules[%s]', v_idx);
            IF jsonb_typeof(v_item) <> 'object' THEN
                RAISE EXCEPTION 'TEMPLATE_INVALID: % is an object', v_path USING ERRCODE = '22023';
            END IF;

            v_exempt := '[]'::jsonb;
            FOR v_sub, v_sidx IN
                SELECT e.value, e.ordinality - 1
                  FROM jsonb_array_elements(COALESCE(
                           public.server_template_json(v_item -> 'exempt_roles', v_path || '.exempt_roles', 'array', 50),
                           '[]'::jsonb)) WITH ORDINALITY e
            LOOP
                IF v_kinds ->> public.server_template_ref(v_sub, format('%s.exempt_roles[%s]', v_path, v_sidx))
                   IS DISTINCT FROM 'role' THEN
                    RAISE EXCEPTION 'TEMPLATE_INVALID: %.exempt_roles[%] names no role', v_path, v_sidx
                        USING ERRCODE = '22023';
                END IF;
                v_exempt := v_exempt || jsonb_build_array(v_sub);
            END LOOP;

            v_refs := '[]'::jsonb;
            FOR v_sub, v_sidx IN
                SELECT e.value, e.ordinality - 1
                  FROM jsonb_array_elements(COALESCE(
                           public.server_template_json(v_item -> 'exempt_channels', v_path || '.exempt_channels', 'array', 100),
                           '[]'::jsonb)) WITH ORDINALITY e
            LOOP
                IF COALESCE(v_kinds ->> public.server_template_ref(v_sub, format('%s.exempt_channels[%s]', v_path, v_sidx)), '')
                   NOT IN ('channel', 'category') THEN
                    RAISE EXCEPTION 'TEMPLATE_INVALID: %.exempt_channels[%] names no channel or category', v_path, v_sidx
                        USING ERRCODE = '22023';
                END IF;
                v_refs := v_refs || jsonb_build_array(v_sub);
            END LOOP;

            v_automod_rules := v_automod_rules || jsonb_build_array(jsonb_build_object(
                'name', public.server_template_text(v_item -> 'name', v_path || '.name', 100, true),
                'rule_type', public.server_template_text(v_item -> 'rule_type', v_path || '.rule_type', 32, true),
                'enabled', public.server_template_bool(v_item -> 'enabled', v_path || '.enabled', true),
                'config', COALESCE(public.server_template_json(v_item -> 'config', v_path || '.config', 'object', NULL), '{}'::jsonb),
                'actions', COALESCE(public.server_template_json(v_item -> 'actions', v_path || '.actions', 'object', NULL), '{}'::jsonb),
                'exempt_roles', v_exempt,
                'exempt_channels', v_refs,
                'position', public.server_template_int(v_item -> 'position', v_path || '.position', v_idx, 0, 2147483647)));
        END LOOP;

        v_automod := jsonb_build_object(
            'enabled', public.server_template_bool(v_automod -> 'enabled', 'automod.enabled', true),
            'alert_channel', v_ref,
            'exempt_bots', public.server_template_bool(v_automod -> 'exempt_bots', 'automod.exempt_bots', true),
            'raid_settings', public.server_template_json(v_automod -> 'raid_settings', 'automod.raid_settings', 'object', NULL),
            'rules', v_automod_rules);
    END IF;

    RETURN jsonb_build_object(
        'server', jsonb_build_object(
            'description', public.server_template_text(v_server -> 'description', 'server.description', 500, false),
            'public', public.server_template_bool(v_server -> 'public', 'server.public', false),
            'allow_cross_server_emojis', public.server_template_bool(v_server -> 'allow_cross_server_emojis',
                                                                     'server.allow_cross_server_emojis', true),
            'rules', v_rules,
            'category', public.server_template_text(v_server -> 'category', 'server.category', 32, false)),
        'roles', v_roles,
        'categories', v_categories,
        'channels', v_channels,
        'settings', v_settings,
        'welcome', v_welcome,
        'automod', v_automod);
END;
$$;

CREATE OR REPLACE FUNCTION public.export_server_template(p_server_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_me uuid := public.get_current_profile_id();
    v_srv public.servers%ROWTYPE;
    v_mask bigint := (1::bigint << array_length(public.permission_bit_names(), 1)) - 1;
    v_low CONSTANT bigint := (1::bigint << 32) - 1;
    v_admin uuid;
    v_everyone uuid;
    v_roles jsonb;
    v_categories jsonb;
    v_channels jsonb;
    v_types jsonb;
    v_order jsonb;
    v_settings jsonb;
    v_welcome jsonb;
    v_automod jsonb;
    v_rows jsonb;
BEGIN
    IF v_me IS NULL THEN
        RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_srv
      FROM public.servers s
     WHERE s.id = p_server_id AND s.is_local_server IS NOT FALSE;
    -- has_permission reads @everyone for any profile, member or not.
    IF NOT FOUND
       OR NOT (v_srv.owner IS NOT DISTINCT FROM v_me
               OR (EXISTS (SELECT 1 FROM public.user_servers us
                            WHERE us.server_id = p_server_id AND us.user_id = v_me AND us.status = 'accepted')
                   AND public.has_permission(v_me, p_server_id, 'MANAGE_SERVER'))) THEN
        RAISE EXCEPTION 'Missing permission: MANAGE_SERVER' USING ERRCODE = '42501';
    END IF;

    SELECT sr.id INTO v_everyone
      FROM public.server_roles sr WHERE sr.server_id = p_server_id AND sr.is_default;
    SELECT sr.id INTO v_admin
      FROM public.server_roles sr
     WHERE sr.server_id = p_server_id AND sr.is_admin AND sr.is_default IS NOT TRUE
     ORDER BY sr.position DESC NULLS LAST, sr.created_at, sr.id
     LIMIT 1;

    -- Refs: r<n>, c<n>, ch<n> in export order; uuid text -> ref.
    SELECT COALESCE(jsonb_object_agg(x.id::text, 'r' || x.n), '{}'::jsonb) INTO v_rows
      FROM (SELECT sr.id, row_number() OVER (ORDER BY COALESCE(sr.position, 0), sr.created_at, sr.id) AS n
              FROM public.server_roles sr WHERE sr.server_id = p_server_id) x;
    SELECT v_rows || COALESCE(jsonb_object_agg(x.id::text, 'c' || x.n), '{}'::jsonb) INTO v_rows
      FROM (SELECT cc.id, row_number() OVER (ORDER BY COALESCE(cc."order", 0), cc.created_at, cc.id) AS n
              FROM public.channel_categories cc WHERE cc.server_id = p_server_id) x;
    SELECT v_rows || COALESCE(jsonb_object_agg(x.id::text, 'ch' || x.n), '{}'::jsonb),
           COALESCE(jsonb_object_agg(x.id::text, x.type), '{}'::jsonb),
           COALESCE(jsonb_object_agg(x.id::text, x.n), '{}'::jsonb)
      INTO v_rows, v_types, v_order
      FROM (SELECT c.id, c.type,
                   row_number() OVER (ORDER BY cc."order" NULLS FIRST, cc.created_at, COALESCE(c."order", 0),
                                               c.created_at, c.id) AS n
              FROM public.channels c
              LEFT JOIN public.channel_categories cc ON cc.id = c.category
             WHERE c.server_id = p_server_id AND c.type IN (0, 1, 15)) x;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
               'ref', v_rows ->> sr.id::text,
               'name', sr.name,
               'color', CASE WHEN sr.color ~ '^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$' THEN sr.color END,
               'position', COALESCE(sr.position, 0),
               'permissions', (COALESCE(sr.permissions, 0) & v_low)::text,
               'permissions_high', (COALESCE(sr.permissions, 0) & v_mask & ~v_low)::text,
               'is_default', COALESCE(sr.is_default, false),
               'is_admin', sr.id IS NOT DISTINCT FROM v_admin,
               'mentionable', COALESCE(sr.mentionable, true),
               'hoist', COALESCE(sr.hoist, false),
               'unicode_emoji', CASE WHEN char_length(sr.unicode_emoji) <= 64 THEN sr.unicode_emoji END)
           ORDER BY COALESCE(sr.position, 0), sr.created_at, sr.id), '[]'::jsonb)
      INTO v_roles
      FROM public.server_roles sr
     WHERE sr.server_id = p_server_id;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
               'ref', v_rows ->> cc.id::text,
               'name', cc.name,
               'order', COALESCE(cc."order", 0))
           ORDER BY COALESCE(cc."order", 0), cc.created_at, cc.id), '[]'::jsonb)
      INTO v_categories
      FROM public.channel_categories cc
     WHERE cc.server_id = p_server_id;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
               'ref', v_rows ->> c.id::text,
               'name', c.name,
               'description', c.description,
               'type', c.type,
               'order', COALESCE(c."order", 0),
               'slowmode_seconds', LEAST(GREATEST(COALESCE(c.slowmode_seconds, 0), 0), 21600),
               'forum', CASE WHEN c.type = 15 THEN (
                   SELECT jsonb_build_object(
                              'sort', fs.default_sort,
                              'layout', fs.default_layout,
                              'require_tag', fs.require_tag,
                              'default_reaction', fs.default_reaction_emoji,
                              'tags', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                                                           'name', ft.name, 'emoji', ft.emoji, 'moderated', ft.moderated)
                                                       ORDER BY ft.position, ft.created_at, ft.id), '[]'::jsonb)
                                         FROM public.forum_tags ft WHERE ft.channel_id = c.id))
                     FROM public.forum_settings fs WHERE fs.channel_id = c.id) END,
               'category', v_rows ->> c.category::text,
               'private', EXISTS (SELECT 1 FROM public.channel_permission_overrides o
                                   WHERE o.channel_id = c.id AND o.role_id = v_everyone AND o.user_id IS NULL
                                     AND (COALESCE(o.deny_permissions, 0) & 2) <> 0
                                     AND (COALESCE(o.allow_permissions, 0) & 2) = 0),
               'overrides', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                                        'role', v_rows ->> o.role_id::text,
                                        'allow', (COALESCE(o.allow_permissions, 0) & v_low)::text,
                                        'deny', (COALESCE(o.deny_permissions, 0) & v_low)::text,
                                        'allow_high', (COALESCE(o.allow_permissions, 0) & v_mask & ~v_low)::text,
                                        'deny_high', (COALESCE(o.deny_permissions, 0) & v_mask & ~v_low)::text)
                                    ORDER BY COALESCE(r.position, 0), r.created_at, r.id), '[]'::jsonb)
                               FROM public.channel_permission_overrides o
                               JOIN public.server_roles r ON r.id = o.role_id AND r.server_id = p_server_id
                              WHERE o.channel_id = c.id AND o.target_type = 'role' AND o.user_id IS NULL))
           ORDER BY (v_order ->> c.id::text)::integer), '[]'::jsonb)
      INTO v_channels
      FROM public.channels c
     WHERE c.server_id = p_server_id AND c.type IN (0, 1, 15);

    SELECT jsonb_build_object(
               'default_role', CASE WHEN ss.default_role_id IS DISTINCT FROM v_admin
                                    THEN v_rows ->> ss.default_role_id::text END,
               'system_channel', CASE WHEN v_types -> ss.system_channel_id::text = '0'::jsonb
                                      THEN v_rows ->> ss.system_channel_id::text END,
               'system_messages_enabled', COALESCE(ss.system_messages_enabled, true),
               'newcomer_alerts', ss.newcomer_alerts,
               'default_message_notifications', COALESCE(ss.default_message_notifications, 'mentions'),
               'invite_permissions', jsonb_build_object(
                   'who_can_create', CASE WHEN ip ->> 'who_can_create' IN ('everyone', 'roles', 'administrators')
                                          THEN ip ->> 'who_can_create' ELSE 'everyone' END,
                   'allowed_roles', (SELECT COALESCE(jsonb_agg(v_rows -> (x #>> '{}')), '[]'::jsonb)
                                       FROM jsonb_array_elements(CASE WHEN jsonb_typeof(ip -> 'allowed_roles') = 'array'
                                                                      THEN ip -> 'allowed_roles' ELSE '[]'::jsonb END) x
                                      WHERE jsonb_typeof(x) = 'string'
                                        AND left(v_rows ->> (x #>> '{}'), 1) = 'r'),
                   'default_expiration', public.server_template_int(ip -> 'default_expiration', '', 1440, 0, 525600, false),
                   'max_expiration', public.server_template_int(ip -> 'max_expiration', '', 0, 0, 525600, false),
                   'allow_temporary', CASE WHEN jsonb_typeof(ip -> 'allow_temporary') = 'boolean'
                                           THEN (ip ->> 'allow_temporary')::boolean ELSE true END,
                   'max_uses_limit', public.server_template_int(ip -> 'max_uses_limit', '', 0, 0, 1000000, false)))
      INTO v_settings
      FROM public.server_settings ss
      CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(ss.invite_permissions) = 'object'
                                      THEN ss.invite_permissions ELSE '{}'::jsonb END AS ip) i
     WHERE ss.server_id = p_server_id;

    SELECT jsonb_build_object(
               'enabled', w.enabled,
               'message', w.message,
               'rules', w.rules,
               'require_acceptance', w.require_acceptance)
      INTO v_welcome
      FROM public.server_welcome_screens w
     WHERE w.server_id = p_server_id;

    SELECT jsonb_build_object(
               'enabled', st.enabled,
               'alert_channel', CASE WHEN v_types -> st.alert_channel_id::text = '0'::jsonb
                                     THEN v_rows ->> st.alert_channel_id::text END,
               'exempt_bots', st.exempt_bots,
               'raid_settings', st.raid_settings,
               'rules', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                                    'name', r.name,
                                    'rule_type', r.rule_type,
                                    'enabled', r.enabled,
                                    'config', r.config,
                                    'actions', r.actions,
                                    'exempt_roles', (SELECT COALESCE(jsonb_agg(v_rows -> x::text ORDER BY o), '[]'::jsonb)
                                                       FROM unnest(r.exempt_role_ids) WITH ORDINALITY u(x, o)
                                                      WHERE left(v_rows ->> x::text, 1) = 'r'),
                                    'exempt_channels', (SELECT COALESCE(jsonb_agg(v_rows -> x::text ORDER BY o), '[]'::jsonb)
                                                          FROM unnest(r.exempt_channel_ids) WITH ORDINALITY u(x, o)
                                                         WHERE left(v_rows ->> x::text, 1) = 'c'),
                                    'position', GREATEST(r.position, 0))
                                ORDER BY r.position, r.created_at, r.id), '[]'::jsonb)
                           FROM public.server_automod_rules r
                          WHERE r.server_id = p_server_id))
      INTO v_automod
      FROM public.server_automod_settings st
     WHERE st.server_id = p_server_id;

    RETURN jsonb_build_object(
        'format', 'harmony.server-template',
        'version', 1,
        'exported_at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        'server', jsonb_build_object(
            'name', v_srv.name,
            'description', v_srv.description,
            'public', COALESCE(v_srv.public, false),
            'allow_cross_server_emojis', COALESCE(v_srv.allow_cross_server_emojis, true),
            'rules', (SELECT COALESCE(jsonb_agg(to_jsonb(left(e #>> '{}', 500)) ORDER BY o), '[]'::jsonb)
                        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_srv.rules) = 'array'
                                                       THEN v_srv.rules ELSE '[]'::jsonb END) WITH ORDINALITY a(e, o)
                       WHERE jsonb_typeof(e) = 'string' AND btrim(e #>> '{}') <> ''),
            'category', v_srv.category),
        'roles', v_roles,
        'categories', v_categories,
        'channels', v_channels,
        'settings', v_settings,
        'welcome', v_welcome,
        'automod', v_automod);
END;
$$;

CREATE OR REPLACE FUNCTION public.create_server_from_template(p_name text, p_template jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_me uuid := public.get_current_profile_id();
    v_name text;
    v_tpl jsonb;
    v_server uuid;
    v_everyone uuid;
    v_admin uuid;
    v_ids jsonb := '{}'::jsonb;
    v_item jsonb;
    v_id uuid;
    v_rank integer := 0;
    v_part jsonb;
BEGIN
    IF v_me IS NULL THEN
        RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
    END IF;

    v_name := public.sanitize_profile_string(p_name, 2147483647, false);
    IF COALESCE(v_name, '') = '' THEN
        RAISE EXCEPTION 'server name must not be blank' USING ERRCODE = '23514';
    END IF;
    IF char_length(v_name) > 100 THEN
        RAISE EXCEPTION 'server name exceeds 100 characters' USING ERRCODE = '23514';
    END IF;

    v_tpl := public.server_template_canonical(p_template);

    INSERT INTO public.servers (name, description, owner, public, allow_cross_server_emojis, rules, category)
    VALUES (v_name,
            v_tpl #>> '{server,description}',
            v_me,
            (v_tpl #>> '{server,public}')::boolean,
            (v_tpl #>> '{server,allow_cross_server_emojis}')::boolean,
            v_tpl #> '{server,rules}',
            v_tpl #>> '{server,category}')
    RETURNING id INTO v_server;

    DELETE FROM public.channels WHERE server_id = v_server;
    DELETE FROM public.channel_categories WHERE server_id = v_server;

    SELECT sr.id INTO v_everyone FROM public.server_roles sr WHERE sr.server_id = v_server AND sr.is_default;
    SELECT sr.id INTO v_admin FROM public.server_roles sr WHERE sr.server_id = v_server AND sr.is_admin;
    IF v_everyone IS NULL OR v_admin IS NULL THEN
        RAISE EXCEPTION 'server creation did not create @everyone and Admin' USING ERRCODE = 'P0002';
    END IF;

    -- Roles ----------------------------------------------------------------
    FOR v_item IN
        SELECT e.value
          FROM jsonb_array_elements(v_tpl -> 'roles') WITH ORDINALITY e
         ORDER BY (e.value ->> 'position')::integer, e.ordinality
    LOOP
        IF (v_item ->> 'is_default')::boolean THEN
            UPDATE public.server_roles
               SET color = v_item ->> 'color',
                   permissions = (v_item ->> 'permissions')::bigint,
                   mentionable = (v_item ->> 'mentionable')::boolean,
                   hoist = (v_item ->> 'hoist')::boolean,
                   unicode_emoji = v_item ->> 'unicode_emoji'
             WHERE id = v_everyone;
            v_id := v_everyone;
        ELSIF (v_item ->> 'is_admin')::boolean THEN
            -- ADMINISTRATOR is bit 0.
            UPDATE public.server_roles
               SET color = v_item ->> 'color',
                   permissions = (v_item ->> 'permissions')::bigint | 1,
                   mentionable = (v_item ->> 'mentionable')::boolean,
                   hoist = (v_item ->> 'hoist')::boolean,
                   unicode_emoji = v_item ->> 'unicode_emoji'
             WHERE id = v_admin;
            v_id := v_admin;
        ELSE
            v_rank := v_rank + 1;
            INSERT INTO public.server_roles
                   (server_id, name, color, position, permissions, is_default, is_admin, mentionable, hoist, unicode_emoji)
            VALUES (v_server, v_item ->> 'name', v_item ->> 'color', v_rank, (v_item ->> 'permissions')::bigint,
                    false, false, (v_item ->> 'mentionable')::boolean, (v_item ->> 'hoist')::boolean,
                    v_item ->> 'unicode_emoji')
            RETURNING id INTO v_id;
        END IF;
        v_ids := v_ids || jsonb_build_object(v_item ->> 'ref', v_id);
    END LOOP;

    -- Categories and channels ----------------------------------------------
    FOR v_item IN SELECT e.value FROM jsonb_array_elements(v_tpl -> 'categories') e LOOP
        INSERT INTO public.channel_categories (server_id, name, "order")
        VALUES (v_server, v_item ->> 'name', (v_item ->> 'order')::integer)
        RETURNING id INTO v_id;
        v_ids := v_ids || jsonb_build_object(v_item ->> 'ref', v_id);
    END LOOP;

    FOR v_item IN SELECT e.value FROM jsonb_array_elements(v_tpl -> 'channels') e LOOP
        -- t_channels_name_rule refuses a name it empties; a template from before the rule may
        -- hold one.
        INSERT INTO public.channels (server_id, name, description, type, "order", slowmode_seconds, category)
        VALUES (v_server,
                COALESCE(NULLIF(public.channel_name_normalized(v_item ->> 'name', (v_item ->> 'type')::integer), ''),
                         CASE WHEN (v_item ->> 'type')::integer = 1 THEN 'voice' ELSE 'channel' END),
                v_item ->> 'description', (v_item ->> 'type')::smallint,
                (v_item ->> 'order')::integer, (v_item ->> 'slowmode_seconds')::integer,
                (v_ids ->> (v_item ->> 'category'))::uuid)
        RETURNING id INTO v_id;
        v_ids := v_ids || jsonb_build_object(v_item ->> 'ref', v_id);

        INSERT INTO public.channel_permission_overrides
               (channel_id, target_type, role_id, user_id, allow_permissions, deny_permissions)
        SELECT v_id, 'role', (v_ids ->> (o ->> 'role'))::uuid, NULL, (o ->> 'allow')::bigint, (o ->> 'deny')::bigint
          FROM jsonb_array_elements(v_item -> 'overrides') o;

        -- VIEW_CHANNEL is bit 1.
        IF (v_item ->> 'private')::boolean THEN
            INSERT INTO public.channel_permission_overrides AS cpo
                   (channel_id, target_type, role_id, user_id, allow_permissions, deny_permissions)
            VALUES (v_id, 'role', v_everyone, NULL, 0, 2)
            ON CONFLICT (channel_id, role_id) WHERE user_id IS NULL DO UPDATE
               SET allow_permissions = COALESCE(cpo.allow_permissions, 0) & ~2::bigint,
                   deny_permissions = COALESCE(cpo.deny_permissions, 0) | 2;
        END IF;

        -- z_channels_forum_settings seeded the forum's settings row.
        IF jsonb_typeof(v_item -> 'forum') = 'object' THEN
            UPDATE public.forum_settings
               SET default_sort = v_item #>> '{forum,sort}',
                   default_layout = v_item #>> '{forum,layout}',
                   require_tag = (v_item #>> '{forum,require_tag}')::boolean,
                   default_reaction_emoji = v_item #>> '{forum,default_reaction}'
             WHERE channel_id = v_id;
            INSERT INTO public.forum_tags (channel_id, name, emoji, moderated, position)
            SELECT v_id, t.value ->> 'name', t.value ->> 'emoji', (t.value ->> 'moderated')::boolean,
                   (t.ordinality - 1)::integer
              FROM jsonb_array_elements(v_item #> '{forum,tags}') WITH ORDINALITY t;
        END IF;
    END LOOP;

    -- Settings -------------------------------------------------------------
    v_part := v_tpl -> 'settings';
    IF jsonb_typeof(v_part) = 'object' THEN
        INSERT INTO public.server_settings AS ss
               (server_id, default_role_id, invite_permissions, default_message_notifications,
                system_channel_id, newcomer_alerts, system_messages_enabled)
        VALUES (v_server,
                (v_ids ->> (v_part ->> 'default_role'))::uuid,
                jsonb_set(v_part -> 'invite_permissions', '{allowed_roles}',
                          (SELECT COALESCE(jsonb_agg(v_ids -> (x #>> '{}')), '[]'::jsonb)
                             FROM jsonb_array_elements(v_part #> '{invite_permissions,allowed_roles}') x)),
                v_part ->> 'default_message_notifications',
                (v_ids ->> (v_part ->> 'system_channel'))::uuid,
                (v_part ->> 'newcomer_alerts')::boolean,
                (v_part ->> 'system_messages_enabled')::boolean)
        ON CONFLICT (server_id) DO UPDATE
           SET default_role_id = EXCLUDED.default_role_id,
               invite_permissions = EXCLUDED.invite_permissions,
               default_message_notifications = EXCLUDED.default_message_notifications,
               system_channel_id = EXCLUDED.system_channel_id,
               newcomer_alerts = EXCLUDED.newcomer_alerts,
               system_messages_enabled = EXCLUDED.system_messages_enabled;
    END IF;

    -- Welcome screen -------------------------------------------------------
    v_part := v_tpl -> 'welcome';
    IF jsonb_typeof(v_part) = 'object' THEN
        PERFORM public.set_server_welcome(v_server, (v_part ->> 'enabled')::boolean, v_part ->> 'message',
                                          v_part -> 'rules', (v_part ->> 'require_acceptance')::boolean);
    END IF;

    -- AutoMod --------------------------------------------------------------
    v_part := v_tpl -> 'automod';
    IF jsonb_typeof(v_part) = 'object' THEN
        DELETE FROM public.server_automod_rules WHERE server_id = v_server;
        PERFORM public.update_server_automod_settings(v_server,
            jsonb_build_object('enabled', v_part -> 'enabled',
                               'exempt_bots', v_part -> 'exempt_bots',
                               'alert_channel_id', v_ids -> (v_part ->> 'alert_channel'))
            || CASE WHEN jsonb_typeof(v_part -> 'raid_settings') = 'object'
                    THEN jsonb_build_object('raid_settings', v_part -> 'raid_settings')
                    ELSE '{}'::jsonb END);
        FOR v_item IN SELECT e.value FROM jsonb_array_elements(v_part -> 'rules') e LOOP
            PERFORM public.upsert_server_automod_rule(v_server, jsonb_build_object(
                'name', v_item -> 'name',
                'rule_type', v_item -> 'rule_type',
                'enabled', v_item -> 'enabled',
                'config', v_item -> 'config',
                'actions', v_item -> 'actions',
                'exempt_role_ids', (SELECT COALESCE(jsonb_agg(v_ids -> (x #>> '{}')), '[]'::jsonb)
                                      FROM jsonb_array_elements(v_item -> 'exempt_roles') x),
                'exempt_channel_ids', (SELECT COALESCE(jsonb_agg(v_ids -> (x #>> '{}')), '[]'::jsonb)
                                         FROM jsonb_array_elements(v_item -> 'exempt_channels') x),
                'position', v_item -> 'position'));
        END LOOP;
    END IF;

    INSERT INTO public.user_servers (server_id, user_id, status)
    VALUES (v_server, v_me, 'accepted')
    ON CONFLICT (user_id, server_id) DO NOTHING;

    RETURN v_server;
END;
$$;

REVOKE ALL ON FUNCTION public.server_template_mask(jsonb, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.server_template_mask(jsonb, text, text) TO service_role;
REVOKE ALL ON FUNCTION public.server_template_canonical(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.server_template_canonical(jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.export_server_template(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.export_server_template(uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.create_server_from_template(text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_server_from_template(text, jsonb) TO authenticated, service_role;

COMMIT;
