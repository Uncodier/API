BEGIN;
SET LOCAL lock_timeout = '5s';

-- Only the service-side cron assertion can enter this schema. Evaluate the
-- shared parent under the authenticated policies, not a service-role SELECT.
CREATE SCHEMA requirement_actor_private;
REVOKE ALL ON SCHEMA requirement_actor_private FROM PUBLIC,anon,authenticated;
GRANT USAGE ON SCHEMA requirement_actor_private TO service_role;

CREATE FUNCTION requirement_actor_private.shared_scope(s uuid,i uuid,u uuid,asset_offset integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' SET role=authenticated SET row_security=on AS $$
DECLARE
  claims text:=jsonb_build_object('sub',u,'role','authenticated','is_anonymous',false)::text;
  names text[]:=ARRAY['request.jwt.claims','request.jwt.claim','request.jwt.claim.sub','request.jwt.claim.role','request.headers','request.cookies'];
  replacements text[]:=ARRAY[claims,claims,u::text,'authenticated','{}','{}'];
  saved text[]:='{}'; sc jsonb; blocked jsonb; result jsonb:='{"state":"denied"}'; rows jsonb;
BEGIN
  FOR n IN 1..cardinality(names) LOOP
    saved:=array_append(saved,coalesce(current_setting(names[n],true),''));
    PERFORM set_config(names[n],replacements[n],true);
  END LOOP;
  IF current_user<>'authenticated' OR current_setting('role')<>'authenticated' OR auth.uid() IS DISTINCT FROM u
    OR auth.jwt() IS DISTINCT FROM claims::jsonb OR NOT row_security_active('public.remote_instances') THEN
    RAISE insufficient_privilege;
  END IF;
  sc:=public.read_workspace_screen_scope(s);
  blocked:=CASE WHEN sc->>'role' IN ('owner','admin') THEN '[]'::jsonb ELSE sc->'blocked_screens' END;
  -- A read-only mention/share is not a workspace execution grant. In addition
  -- to full RLS require the original parent permission for writing run logs.
  IF sc->>'actor_id'=u::text AND sc->>'site_id'=s::text AND sc->'location_restricted'='false'::jsonb
    AND jsonb_typeof(blocked)='array' AND NOT (blocked ?| ARRAY['aiWorkspace','robots','requirements'])
    AND public.user_can(s,'insert') IS TRUE AND EXISTS (
      SELECT FROM public.remote_instances r WHERE (r.id,r.site_id)=(i,s) AND NOT r.is_archived
      AND public.instance_row_access(r.site_id,r.user_id,r.created_by) IS TRUE) THEN
    result:='{"state":"shared"}';
    IF asset_offset IS NOT NULL THEN
      rows:='[]';
      IF NOT (blocked ? 'assets') AND row_security_active('public.assets') THEN
        SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.created_at,a.id),'[]') INTO rows FROM (
          SELECT a.* FROM public.assets a WHERE a.site_id=s AND a.instance_id=i
          ORDER BY a.created_at,a.id LIMIT 200 OFFSET asset_offset
        ) a;
      END IF;
      result:=result||jsonb_build_object('assets',rows);
    END IF;
  END IF;
  FOR n IN 1..cardinality(names) LOOP PERFORM set_config(names[n],saved[n],true); END LOOP;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION requirement_actor_private.shared_scope(uuid,uuid,uuid,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION requirement_actor_private.shared_scope(uuid,uuid,uuid,integer) TO service_role;

-- Keep the canonical lease, generation, stop and session checks in one RPC.
-- The caller cannot select an actor, workspace or instance outside that claim.
CREATE FUNCTION public.assert_requirement_runner_actor(p_requirement_id uuid,p_run_id text,p_generation integer,
  p_session_id uuid,p_site_id uuid,p_user_id uuid,p_instance_id uuid,p_asset_offset integer DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' SET lock_timeout='3s' AS $$
DECLARE is_owner boolean;
BEGIN
  IF current_user<>'service_role' OR current_setting('role') IS DISTINCT FROM 'service_role' THEN RAISE insufficient_privilege; END IF;
  IF p_asset_offset<0 THEN RAISE invalid_parameter_value; END IF;
  IF public.assert_agent_requirement_run(p_requirement_id,p_run_id,p_generation,p_session_id,false,300) IS NOT TRUE THEN
    RETURN '{"state":"inactive"}';
  END IF;
  SELECT i.user_id=r.user_id INTO is_owner FROM public.requirements r
    JOIN public.remote_instances i ON i.id=p_instance_id AND i.site_id=r.site_id AND NOT i.is_archived
    WHERE (r.id,r.site_id,r.user_id)=(p_requirement_id,p_site_id,p_user_id)
      AND r.metadata->>'runner_instance_id'=i.id::text;
  IF NOT FOUND THEN RETURN '{"state":"inactive"}'; END IF;
  IF is_owner THEN RETURN '{"state":"owner"}'; END IF;
  IF public.procurement_workflow_instance_can_read(p_site_id,p_instance_id,p_user_id) IS NOT TRUE THEN
    RETURN '{"state":"denied"}';
  END IF;
  RETURN requirement_actor_private.shared_scope(p_site_id,p_instance_id,p_user_id,p_asset_offset);
END $$;
REVOKE ALL ON FUNCTION public.assert_requirement_runner_actor(uuid,text,integer,uuid,uuid,uuid,uuid,integer)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.assert_requirement_runner_actor(uuid,text,integer,uuid,uuid,uuid,uuid,integer) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;