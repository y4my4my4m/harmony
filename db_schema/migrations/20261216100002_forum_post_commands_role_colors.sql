-- Bot commands in forum posts; role colours are hex.
--
--   bot_command_caller_state    as 20261110400001_bot_slash_commands.sql; a forum (type 15) takes
--                               commands in its posts: p_thread_id names a thread of the forum. The
--                               forum itself (no p_thread_id) stays refused, as it takes no
--                               top-level message (refuse_forum_top_level_message).
--   server_role_color_checked   BEFORE INSERT OR UPDATE OF color on server_roles: a colour that
--                               changes to anything but #rgb, #rrggbb or #rrggbbaa is refused to a
--                               client (22023); an update that leaves the colour as it is passes.
--                               Every other writer (federation, imports, the bot gateway) has it
--                               stored as harmony_private.css_color_hex reads it: "red" as
--                               #ff0000, a colour it cannot read as NULL.
--   Stored colours that are not #rgb, #rrggbb or #rrggbbaa (role editors before 1.3 saved the text
--   typed, bots any string) become what css_color_hex reads, once, before the trigger exists.
--
-- Converges by state: rerunning changes nothing.

BEGIN;

SET LOCAL lock_timeout = '3s';

-- The caller's standing for commands in a channel or thread. o_error is the refusal code, NULL
-- when every member check passes; o_mask holds get_user_permissions in the channel.
CREATE OR REPLACE FUNCTION public.bot_command_caller_state(
    p_user_id uuid, p_channel_id uuid, p_thread_id uuid,
    OUT o_error text, OUT o_server_id uuid, OUT o_mask bigint, OUT o_slowmode integer)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_bits text[] := public.permission_bit_names();
    v_type smallint;
    v_local boolean;
    v_owner uuid;
    v_perms jsonb;
    v_thread_channel uuid;
    v_locked boolean;
    v_i integer;
BEGIN
    o_mask := 0;
    SELECT c.server_id, c.type, COALESCE(c.slowmode_seconds, 0), s.is_local_server, s.owner
      INTO o_server_id, v_type, o_slowmode, v_local, v_owner
      FROM public.channels c
      JOIN public.servers s ON s.id = c.server_id
     WHERE c.id = p_channel_id;
    IF NOT FOUND OR NOT (v_type = 0 OR (v_type = 15 AND p_thread_id IS NOT NULL)) THEN
        o_error := 'BOT_COMMAND_UNAVAILABLE';
        RETURN;
    END IF;

    IF p_user_id IS NULL
       OR (v_owner IS DISTINCT FROM p_user_id AND NOT EXISTS (
               SELECT 1 FROM public.user_servers us
                WHERE us.user_id = p_user_id AND us.server_id = o_server_id AND us.status = 'accepted')) THEN
        o_error := 'BOT_COMMAND_FORBIDDEN';
        RETURN;
    END IF;

    v_perms := public.get_user_permissions(p_user_id, o_server_id, p_channel_id);
    FOR v_i IN 1..array_length(v_bits, 1) LOOP
        IF v_perms -> v_bits[v_i] = 'true'::jsonb THEN
            o_mask := o_mask | (1::bigint << (v_i - 1));
        END IF;
    END LOOP;

    IF v_perms -> 'VIEW_CHANNEL' IS DISTINCT FROM 'true'::jsonb THEN
        o_error := 'BOT_COMMAND_FORBIDDEN';
        RETURN;
    END IF;
    IF v_local IS NOT TRUE OR public.channel_messages_encrypted(p_channel_id) THEN
        o_error := 'BOT_COMMAND_UNAVAILABLE';
        RETURN;
    END IF;

    IF p_thread_id IS NOT NULL THEN
        SELECT t.channel_id, t.locked INTO v_thread_channel, v_locked
          FROM public.threads t WHERE t.id = p_thread_id;
        IF v_thread_channel IS DISTINCT FROM p_channel_id THEN
            o_error := 'BOT_COMMAND_UNAVAILABLE';
            RETURN;
        END IF;
        IF v_locked IS TRUE THEN
            o_error := 'BOT_COMMAND_THREAD_LOCKED';
            RETURN;
        END IF;
        IF v_perms -> 'SEND_MESSAGES_IN_THREADS' IS DISTINCT FROM 'true'::jsonb THEN
            o_error := 'BOT_COMMAND_FORBIDDEN';
            RETURN;
        END IF;
    ELSIF v_perms -> 'SEND_MESSAGES' IS DISTINCT FROM 'true'::jsonb THEN
        o_error := 'BOT_COMMAND_FORBIDDEN';
        RETURN;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.bot_command_caller_state(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- A CSS colour as #rrggbb, or #rrggbbaa when its alpha is below 1; NULL when it names none.
-- #rgb, #rrggbb and #rrggbbaa return as given (lower-cased when padded); #rgba expands. Hex
-- without '#': 3 or 6 digits, or 4 or 8 holding a letter. A decimal integer is Discord's role
-- colour, 0xRRGGBB, 0 for none. The 148 named colours of CSS Color 4. rgb(), rgba(), hsl() and
-- hsla() in the comma and the space syntax, 'none' as 0, hue in deg, rad, grad or turn (CSS
-- Color 4 sections 5 and 7). Anything else is NULL: transparent, currentcolor, system colours,
-- var(), url().
CREATE OR REPLACE FUNCTION harmony_private.css_color_hex(p_color text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
STRICT
PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_color text := lower(btrim(p_color));
    v_hex text;
    v_fn text[];
    v_args text[];
    v_tok text[];
    v_num numeric[] := '{}'::numeric[];
    v_unit text[] := '{}'::text[];
    v_rgb numeric[] := '{}'::numeric[];
    v_alpha numeric := 1::numeric;
    v_h numeric;
    v_s numeric;
    v_l numeric;
    v_n numeric;
    v_k numeric;
BEGIN
    IF p_color ~ '^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$' THEN
        RETURN p_color;
    END IF;

    v_hex := substring(v_color FROM '^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$');
    IF v_hex IS NULL AND v_color ~ '^[0-9a-f]+$'
       AND (length(v_color) IN (3, 6) OR (length(v_color) IN (4, 8) AND v_color ~ '[a-f]')) THEN
        v_hex := v_color;
    END IF;
    IF v_hex IS NOT NULL THEN
        IF length(v_hex) = 4 THEN
            v_hex := regexp_replace(v_hex, '(.)', '\1\1', 'g');
        END IF;
        RETURN '#' || v_hex;
    END IF;

    IF v_color ~ '^[0-9]{1,8}$' THEN
        IF v_color::integer BETWEEN 1 AND 16777215 THEN
            RETURN '#' || lpad(to_hex(v_color::integer), 6, '0');
        END IF;
        RETURN NULL;
    END IF;

    SELECT n.hex INTO v_hex FROM (VALUES
        ('aliceblue', '#f0f8ff'), ('antiquewhite', '#faebd7'), ('aqua', '#00ffff'),
        ('aquamarine', '#7fffd4'), ('azure', '#f0ffff'), ('beige', '#f5f5dc'), ('bisque', '#ffe4c4'),
        ('black', '#000000'), ('blanchedalmond', '#ffebcd'), ('blue', '#0000ff'),
        ('blueviolet', '#8a2be2'), ('brown', '#a52a2a'), ('burlywood', '#deb887'),
        ('cadetblue', '#5f9ea0'), ('chartreuse', '#7fff00'), ('chocolate', '#d2691e'),
        ('coral', '#ff7f50'), ('cornflowerblue', '#6495ed'), ('cornsilk', '#fff8dc'),
        ('crimson', '#dc143c'), ('cyan', '#00ffff'), ('darkblue', '#00008b'), ('darkcyan', '#008b8b'),
        ('darkgoldenrod', '#b8860b'), ('darkgray', '#a9a9a9'), ('darkgreen', '#006400'),
        ('darkgrey', '#a9a9a9'), ('darkkhaki', '#bdb76b'), ('darkmagenta', '#8b008b'),
        ('darkolivegreen', '#556b2f'), ('darkorange', '#ff8c00'), ('darkorchid', '#9932cc'),
        ('darkred', '#8b0000'), ('darksalmon', '#e9967a'), ('darkseagreen', '#8fbc8f'),
        ('darkslateblue', '#483d8b'), ('darkslategray', '#2f4f4f'), ('darkslategrey', '#2f4f4f'),
        ('darkturquoise', '#00ced1'), ('darkviolet', '#9400d3'), ('deeppink', '#ff1493'),
        ('deepskyblue', '#00bfff'), ('dimgray', '#696969'), ('dimgrey', '#696969'),
        ('dodgerblue', '#1e90ff'), ('firebrick', '#b22222'), ('floralwhite', '#fffaf0'),
        ('forestgreen', '#228b22'), ('fuchsia', '#ff00ff'), ('gainsboro', '#dcdcdc'),
        ('ghostwhite', '#f8f8ff'), ('gold', '#ffd700'), ('goldenrod', '#daa520'), ('gray', '#808080'),
        ('green', '#008000'), ('greenyellow', '#adff2f'), ('grey', '#808080'), ('honeydew', '#f0fff0'),
        ('hotpink', '#ff69b4'), ('indianred', '#cd5c5c'), ('indigo', '#4b0082'), ('ivory', '#fffff0'),
        ('khaki', '#f0e68c'), ('lavender', '#e6e6fa'), ('lavenderblush', '#fff0f5'),
        ('lawngreen', '#7cfc00'), ('lemonchiffon', '#fffacd'), ('lightblue', '#add8e6'),
        ('lightcoral', '#f08080'), ('lightcyan', '#e0ffff'), ('lightgoldenrodyellow', '#fafad2'),
        ('lightgray', '#d3d3d3'), ('lightgreen', '#90ee90'), ('lightgrey', '#d3d3d3'),
        ('lightpink', '#ffb6c1'), ('lightsalmon', '#ffa07a'), ('lightseagreen', '#20b2aa'),
        ('lightskyblue', '#87cefa'), ('lightslategray', '#778899'), ('lightslategrey', '#778899'),
        ('lightsteelblue', '#b0c4de'), ('lightyellow', '#ffffe0'), ('lime', '#00ff00'),
        ('limegreen', '#32cd32'), ('linen', '#faf0e6'), ('magenta', '#ff00ff'), ('maroon', '#800000'),
        ('mediumaquamarine', '#66cdaa'), ('mediumblue', '#0000cd'), ('mediumorchid', '#ba55d3'),
        ('mediumpurple', '#9370db'), ('mediumseagreen', '#3cb371'), ('mediumslateblue', '#7b68ee'),
        ('mediumspringgreen', '#00fa9a'), ('mediumturquoise', '#48d1cc'),
        ('mediumvioletred', '#c71585'), ('midnightblue', '#191970'), ('mintcream', '#f5fffa'),
        ('mistyrose', '#ffe4e1'), ('moccasin', '#ffe4b5'), ('navajowhite', '#ffdead'),
        ('navy', '#000080'), ('oldlace', '#fdf5e6'), ('olive', '#808000'), ('olivedrab', '#6b8e23'),
        ('orange', '#ffa500'), ('orangered', '#ff4500'), ('orchid', '#da70d6'),
        ('palegoldenrod', '#eee8aa'), ('palegreen', '#98fb98'), ('paleturquoise', '#afeeee'),
        ('palevioletred', '#db7093'), ('papayawhip', '#ffefd5'), ('peachpuff', '#ffdab9'),
        ('peru', '#cd853f'), ('pink', '#ffc0cb'), ('plum', '#dda0dd'), ('powderblue', '#b0e0e6'),
        ('purple', '#800080'), ('rebeccapurple', '#663399'), ('red', '#ff0000'),
        ('rosybrown', '#bc8f8f'), ('royalblue', '#4169e1'), ('saddlebrown', '#8b4513'),
        ('salmon', '#fa8072'), ('sandybrown', '#f4a460'), ('seagreen', '#2e8b57'),
        ('seashell', '#fff5ee'), ('sienna', '#a0522d'), ('silver', '#c0c0c0'), ('skyblue', '#87ceeb'),
        ('slateblue', '#6a5acd'), ('slategray', '#708090'), ('slategrey', '#708090'),
        ('snow', '#fffafa'), ('springgreen', '#00ff7f'), ('steelblue', '#4682b4'), ('tan', '#d2b48c'),
        ('teal', '#008080'), ('thistle', '#d8bfd8'), ('tomato', '#ff6347'), ('turquoise', '#40e0d0'),
        ('violet', '#ee82ee'), ('wheat', '#f5deb3'), ('white', '#ffffff'), ('whitesmoke', '#f5f5f5'),
        ('yellow', '#ffff00'), ('yellowgreen', '#9acd32')
    ) n(name, hex) WHERE n.name = v_color;
    IF v_hex IS NOT NULL THEN
        RETURN v_hex;
    END IF;

    v_fn := regexp_match(v_color, '^(rgb|hsl)a?\((.*)\)$');
    IF v_fn IS NULL THEN
        RETURN NULL;
    END IF;
    IF strpos(v_fn[2], ',') > 0 THEN
        v_args := regexp_split_to_array(btrim(v_fn[2]), '\s*,\s*');
    ELSE
        v_tok := regexp_match(btrim(v_fn[2]), '^([^\s/]+)\s+([^\s/]+)\s+([^\s/]+)\s*(?:/\s*([^\s/]+))?$');
        IF v_tok IS NULL THEN
            RETURN NULL;
        END IF;
        v_args := v_tok[1:3];
        IF v_tok[4] IS NOT NULL THEN
            v_args := array_append(v_args, v_tok[4]);
        END IF;
    END IF;
    IF cardinality(v_args) NOT IN (3, 4) THEN
        RETURN NULL;
    END IF;
    FOR v_i IN 1 .. cardinality(v_args) LOOP
        IF v_args[v_i] = 'none' THEN
            v_tok := ARRAY['0', NULL];
        ELSE
            v_tok := regexp_match(v_args[v_i],
                '^([+-]?(?:[0-9]{1,10}(?:\.[0-9]{0,10})?|\.[0-9]{1,10})(?:e[+-]?[0-9]{1,3})?)(%|deg|rad|grad|turn)?$');
            IF v_tok IS NULL THEN
                RETURN NULL;
            END IF;
        END IF;
        v_num := array_append(v_num, v_tok[1]::numeric);
        v_unit := array_append(v_unit, v_tok[2]);
    END LOOP;

    IF cardinality(v_num) = 4 THEN
        IF v_unit[4] IS NOT NULL AND v_unit[4] <> '%' THEN
            RETURN NULL;
        END IF;
        v_alpha := greatest(0, least(1, CASE WHEN v_unit[4] = '%' THEN v_num[4] / 100 ELSE v_num[4] END));
    END IF;

    IF v_fn[1] = 'rgb' THEN
        FOR v_i IN 1 .. 3 LOOP
            IF v_unit[v_i] IS NOT NULL AND v_unit[v_i] <> '%' THEN
                RETURN NULL;
            END IF;
            v_rgb := array_append(v_rgb, greatest(0, least(255,
                CASE WHEN v_unit[v_i] = '%' THEN v_num[v_i] * 2.55 ELSE v_num[v_i] END)));
        END LOOP;
    ELSE
        IF v_unit[1] = '%' OR COALESCE(v_unit[2], '%') <> '%' OR COALESCE(v_unit[3], '%') <> '%' THEN
            RETURN NULL;
        END IF;
        v_h := v_num[1] * CASE v_unit[1] WHEN 'rad' THEN 180 / pi()::numeric WHEN 'grad' THEN 0.9
                                         WHEN 'turn' THEN 360 ELSE 1 END;
        v_h := mod(v_h, 360);
        IF v_h < 0 THEN
            v_h := v_h + 360;
        END IF;
        v_s := greatest(0, least(1, v_num[2] / 100));
        v_l := greatest(0, least(1, v_num[3] / 100));
        -- CSS Color 4, hslToRgb: channels at n = 0, 8, 4.
        FOREACH v_n IN ARRAY ARRAY[0, 8, 4]::numeric[] LOOP
            v_k := mod(v_n + v_h / 30, 12);
            v_rgb := array_append(v_rgb,
                255 * (v_l - v_s * least(v_l, 1 - v_l) * greatest(-1, least(v_k - 3, 9 - v_k, 1))));
        END LOOP;
    END IF;

    RETURN '#' || lpad(to_hex(round(v_rgb[1])::integer), 2, '0')
               || lpad(to_hex(round(v_rgb[2])::integer), 2, '0')
               || lpad(to_hex(round(v_rgb[3])::integer), 2, '0')
               || CASE WHEN v_alpha < 1 THEN lpad(to_hex(round(v_alpha * 255)::integer), 2, '0') ELSE '' END;
END;
$$;

REVOKE ALL ON FUNCTION harmony_private.css_color_hex(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harmony_private.css_color_hex(text) TO service_role;

-- A colour reaches CSS on every viewer (role chips, mention pills, settings dots); url() and
-- image functions there load a resource.
CREATE OR REPLACE FUNCTION public.server_role_color_checked()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.color IS NULL OR NEW.color ~ '^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$' THEN
        RETURN NEW;
    END IF;
    IF current_user NOT IN ('authenticated', 'anon') THEN
        NEW.color := harmony_private.css_color_hex(NEW.color);
    ELSIF TG_OP = 'INSERT' OR NEW.color IS DISTINCT FROM OLD.color THEN
        RAISE EXCEPTION 'a role colour is #rgb, #rrggbb or #rrggbbaa' USING ERRCODE = '22023';
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.server_role_color_checked() FROM PUBLIC, anon, authenticated;

UPDATE public.server_roles
   SET color = harmony_private.css_color_hex(color)
 WHERE color !~ '^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$';

CREATE OR REPLACE TRIGGER a_server_roles_color_checked
    BEFORE INSERT OR UPDATE OF color ON public.server_roles
    FOR EACH ROW EXECUTE FUNCTION public.server_role_color_checked();

COMMIT;
