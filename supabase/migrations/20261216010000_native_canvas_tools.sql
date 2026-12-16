BEGIN;
SET LOCAL lock_timeout='5s';

-- Protect the host's one-way proof on INSERT AND UPDATE. Read access to an
-- action's ID or hash must never confer agent authorship. The existing guard
-- on lead_bulk_user_session also freezes the other metadata and the identity
-- columns of live interactive actions (apart from stopping the action).
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid WHERE tgrelid='public.instance_logs'::regclass
    AND tgname='assistant_lead_bulk_session_guard' AND tgfoid='public.guard_assistant_lead_bulk_session()'::regprocedure
    AND p.proowner='postgres'::regrole AND NOT p.prosecdef AND md5(p.prosrc)='a02e116e62eeb5593644267f1090b053'
    AND tgenabled IN ('O','A') AND tgtype=23 AND tgqual IS NULL AND tgattr=''::int2vector) THEN
    RAISE EXCEPTION 'Install protected interactive user actions first';
  END IF;
  -- An action log is not the head. Require the canonical API watermark and its
  -- trusted, monotonic INSERT trigger, not a fresh scan or a Canvas-only head.
  IF NOT EXISTS (SELECT FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid WHERE tgrelid='public.instance_logs'::regclass
    AND tgname='ask_record_head' AND tgfoid='connector_result_private.advance_record_turn()'::regprocedure
    AND p.proowner='postgres'::regrole AND p.prosecdef AND md5(p.prosrc)='6be71fde827e113555e17ab3e968d49f'
    AND tgenabled IN ('O','A') AND tgtype=5 AND NOT tgdeferrable
    AND strpos(pg_get_triggerdef(t.oid),' WHEN (((new.log_type = ''user_action''::text) AND new.trusted_user_action)) EXECUTE FUNCTION ')>0)
    OR NOT EXISTS (SELECT FROM pg_class WHERE oid='connector_result_private.record_turn_heads'::regclass
      AND relowner='postgres'::regrole AND relrowsecurity) THEN
    RAISE EXCEPTION 'Install the protected Ask record turn head first';
  END IF;
END $$;
CREATE FUNCTION screen_turn_private.guard_native_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
  IF current_user NOT IN ('postgres','supabase_admin','service_role') AND (
    (TG_OP='INSERT' AND NEW.details ? 'native_canvas_owner_hash') OR
    (TG_OP='UPDATE' AND NEW.details->'native_canvas_owner_hash' IS DISTINCT FROM OLD.details->'native_canvas_owner_hash')
  ) THEN RAISE insufficient_privilege; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION screen_turn_private.guard_native_owner() FROM PUBLIC,anon,authenticated,service_role;
REVOKE TRIGGER ON public.instance_logs FROM PUBLIC,anon,authenticated;
CREATE TRIGGER native_canvas_proof_guard BEFORE INSERT OR UPDATE ON public.instance_logs
  FOR EACH ROW EXECUTE FUNCTION screen_turn_private.guard_native_owner();

-- The head is private even from the RLS-bound Canvas writer. Only let that
-- writer test one exact action epoch. Never expose the current action ID or
-- grant schema/table access to perform a locking SELECT as the runtime.
CREATE FUNCTION screen_turn_private.require_native_head(i uuid,a uuid,admitted_at timestamptz,writing boolean) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF writing THEN
    PERFORM FROM connector_result_private.record_turn_heads h WHERE (h.instance_id,h.action_id,h.created_at)=(i,a,admitted_at) FOR SHARE;
  ELSE
    PERFORM FROM connector_result_private.record_turn_heads h WHERE (h.instance_id,h.action_id,h.created_at)=(i,a,admitted_at);
  END IF;
  IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
END $$;
REVOKE ALL ON FUNCTION screen_turn_private.require_native_head(uuid,uuid,timestamptz,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION screen_turn_private.require_native_head(uuid,uuid,timestamptz,boolean) TO screen_turn_runtime;

CREATE FUNCTION screen_turn_private.native_scope(s uuid,i uuid,a uuid,proof text,writing boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE actor uuid:=auth.uid(); scope jsonb; blocked jsonb; admitted_at timestamptz; admitted_details jsonb;
BEGIN
  IF actor IS NULL OR (auth.jwt()->>'role') IS DISTINCT FROM 'authenticated' OR
    (auth.jwt()->>'is_anonymous') IS DISTINCT FROM 'false' OR proof IS NULL OR length(proof)<>64 OR proof !~ '^[0-9a-f]+$' OR
    current_setting('transaction_isolation')<>'read committed' THEN RAISE insufficient_privilege; END IF;
  IF writing THEN
    PERFORM FROM public.remote_instances WHERE (id,site_id)=(i,s) AND NOT is_archived FOR SHARE;
    IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  END IF;
  IF NOT EXISTS(SELECT FROM public.remote_instances r WHERE (r.id,r.site_id)=(i,s) AND NOT r.is_archived
    AND public.instance_row_access(r.site_id,r.user_id,r.created_by) IS TRUE) THEN RAISE insufficient_privilege; END IF;
  SELECT l.created_at,l.details INTO admitted_at,admitted_details FROM public.instance_logs l WHERE (l.id,l.site_id,l.instance_id,l.user_id)=(a,s,i,actor)
      AND l.log_type='user_action' AND l.trusted_user_action IS TRUE AND l.details->>'prompt_source'='assistant_route'
      AND l.details->>'status'='running' AND l.details->>'instance_node_id' IS NULL
      AND l.details->'lead_bulk_user_session'='true'::jsonb AND l.details->>'execution_mode'='direct'
      AND l.details->>'native_canvas_owner_hash'=encode(sha256(convert_to(proof,'UTF8')),'hex')
      AND l.details @> '{"assistant_recovery":{"respawnCount":0,"inFlight":true,"execution":{"callerSource":"interactive","catalogUserSession":true,"executionMode":"direct"}}}'::jsonb
      AND NOT ((l.details->'assistant_recovery') ? 'lease_token')
      AND NOT ((l.details#>'{assistant_recovery,execution}') ? 'instanceNodeId')
      AND coalesce(l.details#>'{assistant_recovery,execution,expectedResultsAmount}','1'::jsonb)='1'::jsonb;
  IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  PERFORM screen_turn_private.require_native_head(i,a,admitted_at,writing);
  IF writing THEN
    -- Lock order: parent, head, action. A concurrent supersession either
    -- commits first (the matching head is gone on recheck) or waits for the
    -- Canvas transaction. Revalidate the qualified action under its lock too.
    PERFORM FROM public.instance_logs l WHERE (l.id,l.site_id,l.instance_id,l.user_id,l.created_at)=(a,s,i,actor,admitted_at)
      AND l.log_type='user_action' AND l.trusted_user_action IS TRUE AND l.details=admitted_details FOR SHARE;
    IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
    PERFORM screen_turn_private.lock_rollout(s);
  END IF;
  scope:=public.read_workspace_screen_scope(s);
  blocked:=CASE WHEN scope->>'role' IN ('owner','admin') THEN '[]'::jsonb ELSE scope->'blocked_screens' END;
  IF (scope->>'actor_id') IS DISTINCT FROM actor::text OR (scope->>'site_id') IS DISTINCT FROM s::text
    OR NOT coalesce(scope->>'role' IN ('owner','admin','collaborator','marketing'),false)
    OR (scope->'location_restricted') IS DISTINCT FROM 'false'::jsonb OR jsonb_typeof(blocked) IS DISTINCT FROM 'array'
    OR blocked ?| ARRAY['aiWorkspace','robots','canvases']
    OR (scope#>'{canvas_features,editor}') IS DISTINCT FROM 'true'::jsonb
    OR (scope#>'{canvas_features,assistant}') IS DISTINCT FROM 'true'::jsonb THEN RAISE insufficient_privilege; END IF;
  RETURN jsonb_build_object('actor_id',actor,'instance_id',i,'site_id',s,'action_id',a,
    'assets',NOT (blocked ? 'assets'),'media',NOT (blocked ? 'assets') AND coalesce(scope#>'{canvas_features,media}'='true'::jsonb,false));
END $$;
REVOKE ALL ON FUNCTION screen_turn_private.native_scope(uuid,uuid,uuid,text,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION screen_turn_private.native_scope(uuid,uuid,uuid,text,boolean) TO screen_turn_runtime;

CREATE FUNCTION public.inspect_native_canvas(p_site_id uuid,p_instance_id uuid,p_action_id uuid,p_owner text) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET row_security=on SET search_path='' AS $$
  SELECT screen_turn_private.native_scope(p_site_id,p_instance_id,p_action_id,p_owner,false);
$$;

-- Exact case-insensitive matches only, on active rows visible by RLS. Never
-- select the first result from substring search as an implicit edit target.
CREATE FUNCTION public.native_canvas_title(p_site_id uuid,p_title text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $$
BEGIN
  IF p_title IS NULL OR length(p_title) NOT BETWEEN 1 AND 200 THEN RAISE invalid_parameter_value; END IF;
  RETURN (SELECT coalesce(jsonb_agg(to_jsonb(c)),'[]'::jsonb) FROM
    (SELECT id AS canvas_id,title,head_version FROM public.canvases WHERE site_id=p_site_id AND archived_at IS NULL
      AND lower(title)=lower(p_title) ORDER BY id LIMIT 2) c);
END $$;
REVOKE ALL ON FUNCTION public.native_canvas_title(uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.native_canvas_title(uuid,text) TO authenticated;

CREATE FUNCTION public.write_native_canvas(p_site_id uuid,p_instance_id uuid,p_action_id uuid,p_owner text,
  p_command jsonb,p_exact_title text,p_asset_refs uuid[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET row_security=on SET search_path='' SET lock_timeout='3s' AS $$
DECLARE matches jsonb; op uuid;
BEGIN
  PERFORM screen_turn_private.native_scope(p_site_id,p_instance_id,p_action_id,p_owner,true);
  PERFORM screen_turn_private.check_assets(p_site_id,p_asset_refs);
  IF coalesce(p_command->>'action','') NOT IN ('create','clone_version','restore_version','replace','patch') THEN RAISE invalid_parameter_value; END IF;
  IF p_exact_title IS NOT NULL THEN
    -- The command engine takes this same per-site fence. No duplicate, archive
    -- or rename may race title resolution through the original writer.
    PERFORM pg_advisory_xact_lock(hashtextextended('canvas-command:'||p_site_id::text,24000));
    matches:=public.native_canvas_title(p_site_id,p_exact_title);
    IF jsonb_array_length(matches)<>1 OR matches#>>'{0,canvas_id}' IS DISTINCT FROM p_command->>'canvas_id' THEN
      RETURN jsonb_build_object('error',jsonb_build_object('code','stale_selection')); END IF;
  END IF;
  -- Exactly one operation per host action. A different input cannot create a
  -- second effect. Canonical command validation, revision CAS, producer-bound
  -- journal hashes and binding challenge/commit all remain in the same engine.
  -- The legacy screen API accepts user-selected operation/request IDs. Never
  -- reuse a public action ID as the operation key in that shared namespace.
  op:=left(encode(sha256(convert_to('native-canvas-op:v1:'||p_action_id::text||':'||p_owner,'UTF8')),'hex'),32)::uuid;
  RETURN canvas_private.execute_command(p_site_id,op,p_command,p_action_id,1);
END $$;
GRANT CREATE ON SCHEMA public TO screen_turn_runtime;
ALTER FUNCTION public.inspect_native_canvas(uuid,uuid,uuid,text) OWNER TO screen_turn_runtime;
ALTER FUNCTION public.write_native_canvas(uuid,uuid,uuid,text,jsonb,text,uuid[]) OWNER TO screen_turn_runtime;
REVOKE CREATE ON SCHEMA public FROM screen_turn_runtime;
REVOKE ALL ON FUNCTION public.inspect_native_canvas(uuid,uuid,uuid,text),public.write_native_canvas(uuid,uuid,uuid,text,jsonb,text,uuid[])
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.inspect_native_canvas(uuid,uuid,uuid,text),public.write_native_canvas(uuid,uuid,uuid,text,jsonb,text,uuid[])
  TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;