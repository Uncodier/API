-- Rollback after draining new workers: drop only the eight-argument overload.
-- The seven-argument writer retains its original action-scoped journal for old workers.
BEGIN;
SET LOCAL lock_timeout='5s';

CREATE FUNCTION public.write_native_canvas(p_site_id uuid,p_instance_id uuid,p_action_id uuid,p_owner text,
  p_command jsonb,p_exact_title text,p_asset_refs uuid[],p_call_key text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET row_security=on SET search_path='' SET lock_timeout='3s' AS $$
DECLARE matches jsonb; op uuid;
BEGIN
  PERFORM screen_turn_private.native_scope(p_site_id,p_instance_id,p_action_id,p_owner,true);
  PERFORM screen_turn_private.check_assets(p_site_id,p_asset_refs);
  IF p_call_key IS NULL OR p_call_key !~ '^[0-9a-f]{64}$' OR
     coalesce(p_command->>'action','') NOT IN ('create','clone_version','restore_version','replace','patch') THEN
    RAISE invalid_parameter_value;
  END IF;
  IF p_exact_title IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('canvas-command:'||p_site_id::text,24000));
    matches:=public.native_canvas_title(p_site_id,p_exact_title);
    IF jsonb_array_length(matches)<>1 OR matches#>>'{0,canvas_id}' IS DISTINCT FROM p_command->>'canvas_id' THEN
      RETURN jsonb_build_object('error',jsonb_build_object('code','stale_selection'));
    END IF;
  END IF;
  -- One immutable operation per invocation, including its binding challenge.
  -- execute_command owns same-input replay, input mismatch and revision CAS.
  op:=left(encode(sha256(convert_to('native-canvas-op:v2:'||p_action_id::text||':'||p_owner||':'||p_call_key,'UTF8')),'hex'),32)::uuid;
  RETURN canvas_private.execute_command(p_site_id,op,p_command,p_action_id,1);
END $$;
GRANT CREATE ON SCHEMA public TO screen_turn_runtime;
ALTER FUNCTION public.write_native_canvas(uuid,uuid,uuid,text,jsonb,text,uuid[],text) OWNER TO screen_turn_runtime;
REVOKE CREATE ON SCHEMA public FROM screen_turn_runtime;
REVOKE ALL ON FUNCTION public.write_native_canvas(uuid,uuid,uuid,text,jsonb,text,uuid[],text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.write_native_canvas(uuid,uuid,uuid,text,jsonb,text,uuid[],text) TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;