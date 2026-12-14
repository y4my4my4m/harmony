-- A deleted forum tag's cascade broadcasts no thread change; a grant names permission bits only.
--
--   broadcast_thread_change   as 20261110900004_history_import_quiet.sql; quiet under
--                             harmony.forum_tag_cascade too: forum_tag_deleted
--                             (20261203100001_forum_channels.sql) removes the tag from every post
--                             carrying it, and the forum's one forum:update stands for them.
--   assert_grantable_bits     as 20261010500001_server_manager_writes.sql; checks every bit of the
--                             mask, 0 to 63: a bit permission_bit_names() does not name is refused,
--                             ADMINISTRATOR or not.
--   trigger_federate_thread   as 20260101000000_baseline.sql, with a WHEN clause that skips it under
--                             harmony.forum_tag_cascade.
--
-- Converges by state: rerunning changes nothing.

BEGIN;

SET LOCAL lock_timeout = '3s';

CREATE OR REPLACE FUNCTION public.broadcast_thread_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_channel_id uuid;
  v_server_id  uuid;
BEGIN
    IF public.is_history_import()
       OR current_setting('harmony.forum_tag_cascade', true) = 'on' THEN
        RETURN COALESCE(NEW, OLD);
    END IF;
  IF TG_OP = 'DELETE' THEN
    v_channel_id := OLD.channel_id;
  ELSE
    v_channel_id := NEW.channel_id;
  END IF;

  SELECT server_id INTO v_server_id
  FROM channels
  WHERE id = v_channel_id;

  IF v_server_id IS NULL THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF public.channel_is_restricted(v_channel_id) THEN
    PERFORM realtime.send(
      jsonb_build_object(
        'type', 'thread:' || lower(TG_OP),
        'restricted', true,
        'new', CASE WHEN TG_OP != 'DELETE' THEN jsonb_build_object(
                 'id', NEW.id, 'channel_id', NEW.channel_id) ELSE NULL END,
        'old', CASE WHEN TG_OP != 'INSERT' THEN jsonb_build_object(
                 'id', OLD.id, 'channel_id', OLD.channel_id) ELSE NULL END
      ),
      'server_event',
      'server-structure:' || v_server_id::text,
      true
    );
  ELSE
    PERFORM realtime.send(
      jsonb_build_object(
        'type', 'thread:' || lower(TG_OP),
        'new', CASE WHEN TG_OP != 'DELETE' THEN to_jsonb(NEW) ELSE NULL END,
        'old', CASE WHEN TG_OP != 'INSERT' THEN to_jsonb(OLD) ELSE NULL END
      ),
      'server_event',
      'server-structure:' || v_server_id::text,
      true
    );
  END IF;

  RETURN COALESCE(NEW, OLD);
EXCEPTION WHEN OTHERS THEN
  RETURN COALESCE(NEW, OLD);
END;
$function$;

-- Raises 42501 when p_bits sets a bit permission_bit_names() does not name, or names a permission
-- p_permissions (get_user_permissions output) lacks. ADMINISTRATOR grants every named bit.
CREATE OR REPLACE FUNCTION public.assert_grantable_bits(p_permissions jsonb, p_bits bigint)
RETURNS void
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    v_names text[] := public.permission_bit_names();
    i int;
BEGIN
    IF p_bits IS NULL OR p_bits = 0 THEN
        RETURN;
    END IF;
    IF (p_bits & ~((1::bigint << cardinality(v_names)) - 1)) <> 0 THEN
        RAISE EXCEPTION 'Cannot grant permission bits that name no permission' USING ERRCODE = '42501';
    END IF;
    IF COALESCE((p_permissions->>'ADMINISTRATOR')::boolean, false) THEN
        RETURN;
    END IF;
    FOR i IN 1..cardinality(v_names) LOOP
        IF (p_bits & (1::bigint << (i - 1))) <> 0
           AND NOT COALESCE((p_permissions->>v_names[i])::boolean, false) THEN
            RAISE EXCEPTION 'Cannot grant % without holding it', v_names[i] USING ERRCODE = '42501';
        END IF;
    END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.assert_grantable_bits(jsonb, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assert_grantable_bits(jsonb, bigint) TO authenticated, service_role;

-- trigger_queue_thread_federation's body is one EXCEPTION block: a subtransaction per row. The
-- tag cascade changes applied_tags only, which the function ignores under the flag.
DROP TRIGGER IF EXISTS trigger_federate_thread ON public.threads;
CREATE TRIGGER trigger_federate_thread
    BEFORE INSERT OR UPDATE ON public.threads
    FOR EACH ROW
    WHEN (current_setting('harmony.forum_tag_cascade', true) IS DISTINCT FROM 'on')
    EXECUTE FUNCTION public.trigger_queue_thread_federation();

COMMIT;

NOTIFY pgrst, 'reload schema';
