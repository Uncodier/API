BEGIN;
SET LOCAL lock_timeout='5s';

-- Preserve the previous sealed fields for already-admitted actions. A user
-- cannot supply, swap or remove the host proof or retry evidence.
CREATE OR REPLACE FUNCTION screen_turn_private.guard_native_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE k text;
BEGIN
  IF current_user NOT IN ('postgres','supabase_admin','service_role') THEN
    FOREACH k IN ARRAY ARRAY['assistant_owner_hash','native_canvas_owner_hash','tool_retry_fingerprint','canvas_retry_fingerprint'] LOOP
      IF (TG_OP='INSERT' AND NEW.details ? k) OR
         (TG_OP='UPDATE' AND NEW.details->k IS DISTINCT FROM OLD.details->k) THEN RAISE insufficient_privilege; END IF;
    END LOOP;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION screen_turn_private.native_scope(s uuid,i uuid,a uuid,proof text,writing boolean) RETURNS jsonb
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
      AND coalesce(l.details->>'assistant_owner_hash',l.details->>'native_canvas_owner_hash')=encode(sha256(convert_to(proof,'UTF8')),'hex')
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

-- Media creation/worker admission stays opt-in. Already stored evidence is a
-- read: current asset and revision RLS, Team Access and exact generation apply.
CREATE OR REPLACE FUNCTION canvas_private.job_allowed(j canvas_private.media_jobs) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path='' AS $$
BEGIN
  IF NOT canvas_private.is_request_actor(j.actor) THEN RETURN false; END IF;
  IF NOT EXISTS(SELECT FROM public.canvas_site_features f WHERE f.site_id=j.site_id AND f.media_enabled) THEN RETURN false; END IF;
  RETURN EXISTS(SELECT FROM canvas_private.media_layers l JOIN canvas_private.read_layer(j.site_id,j.canvas_id,j.version,l.layer_id) v ON (v.asset_id,v.job_id)=(j.asset_id,j.id)
    WHERE (l.canvas_id,l.version,l.job_id)=(j.canvas_id,j.version,j.id)) AND EXISTS(SELECT FROM public.canvases WHERE id=j.canvas_id AND archived_at IS NULL);
END; $$;

CREATE OR REPLACE FUNCTION canvas_private.read_layer(p_site uuid,p_canvas uuid,p_version int,p_layer text) RETURNS SETOF canvas_private.media_layers
LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT l.* FROM canvas_private.media_layers l JOIN canvas_private.canvas_revision_assets r USING(canvas_id,version,asset_id)
    JOIN canvas_private.checked_source(p_site,l.asset_id) s ON (s.digest,s.object_id,s.object_version)=(r.digest,r.object_id,r.object_version)
    WHERE (r.site_id,l.canvas_id,l.version,l.layer_id)=(p_site,p_canvas,p_version,p_layer) AND canvas_private.can_row(p_site,p_canvas,'select')
      AND canvas_private.revision_visible(p_site,p_canvas,p_version)
      AND canvas_private.is_request_actor(auth.uid());
$$;

COMMIT;
