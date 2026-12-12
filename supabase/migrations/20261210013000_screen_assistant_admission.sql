BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
-- Install after Canvas and workspace-screen migrations. No schema exposure in
-- PostgREST. Invoker functions retain the delegating user's RLS on resources.
CREATE SCHEMA screen_turn_private;
REVOKE ALL ON SCHEMA screen_turn_private FROM PUBLIC,anon,authenticated,service_role;
-- The RPC owner inherits authenticated row policies; it does not own any
-- resource/ledger table and is not assignable by the JWT authenticator.
CREATE ROLE screen_turn_runtime NOLOGIN INHERIT NOSUPERUSER NOBYPASSRLS;
GRANT authenticated TO screen_turn_runtime;
GRANT screen_turn_runtime TO postgres;
GRANT USAGE ON SCHEMA screen_turn_private TO screen_turn_runtime;
CREATE TABLE screen_turn_private.bindings (
  site_id uuid NOT NULL REFERENCES public.sites ON DELETE CASCADE, actor uuid NOT NULL,
  instance_id uuid PRIMARY KEY REFERENCES public.remote_instances ON DELETE CASCADE, screen text NOT NULL, resource_id uuid NOT NULL
);
CREATE TABLE screen_turn_private.turns (
  site_id uuid NOT NULL REFERENCES public.sites ON DELETE CASCADE, actor uuid NOT NULL, request_id uuid NOT NULL,
  instance_id uuid NOT NULL, node_id uuid, screen text NOT NULL CHECK(screen IN ('canvases','contentCreator','assets','collection')),
  resource_id uuid NOT NULL, version integer CHECK(version>0), read_only boolean NOT NULL,
  node_run_updated_at timestamptz CHECK (node_run_updated_at IS NULL OR (node_id IS NOT NULL AND screen='contentCreator' AND NOT read_only)),
  owner_hash text NOT NULL CHECK (owner_hash ~ '^[a-f0-9]{64}$'),
  asset_refs uuid[] NOT NULL CHECK (cardinality(asset_refs)<=16 AND array_position(asset_refs,NULL) IS NULL),
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'), started_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(site_id,actor,request_id)
);
CREATE INDEX ON screen_turn_private.turns(site_id,actor,started_at DESC);
CREATE INDEX screen_turn_history ON screen_turn_private.turns(site_id,actor,instance_id,screen,resource_id,version,node_id,started_at DESC);
CREATE UNIQUE INDEX screen_turn_run_once ON screen_turn_private.turns(site_id,instance_id,node_id,node_run_updated_at) WHERE node_run_updated_at IS NOT NULL;
CREATE TABLE screen_turn_private.effects (
  site_id uuid NOT NULL, actor uuid NOT NULL, request_id uuid NOT NULL, step integer NOT NULL CHECK(step BETWEEN 1 AND 10),
  operation_id uuid NOT NULL, PRIMARY KEY(site_id,actor,request_id,step), UNIQUE(site_id,actor,operation_id),
  FOREIGN KEY(site_id,actor,request_id) REFERENCES screen_turn_private.turns ON DELETE CASCADE
);
CREATE TABLE screen_turn_private.terminals (
  site_id uuid NOT NULL,actor uuid NOT NULL,request_id uuid NOT NULL,
  status text NOT NULL CHECK(status IN ('completed','failed','unknown')), finished_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(site_id,actor,request_id), FOREIGN KEY(site_id,actor,request_id) REFERENCES screen_turn_private.turns ON DELETE CASCADE
);
ALTER TABLE screen_turn_private.terminals ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_terminal ON screen_turn_private.terminals TO authenticated USING(actor=auth.uid()) WITH CHECK(actor=auth.uid());
ALTER TABLE screen_turn_private.bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE screen_turn_private.turns ENABLE ROW LEVEL SECURITY;
ALTER TABLE screen_turn_private.effects ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_binding ON screen_turn_private.bindings TO authenticated USING(actor=auth.uid()) WITH CHECK(actor=auth.uid());
CREATE POLICY own_turn ON screen_turn_private.turns TO authenticated USING(actor=auth.uid()) WITH CHECK(actor=auth.uid());
CREATE POLICY own_effect ON screen_turn_private.effects TO authenticated USING(actor=auth.uid()) WITH CHECK(actor=auth.uid());
REVOKE ALL ON ALL TABLES IN SCHEMA screen_turn_private FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON ALL TABLES IN SCHEMA screen_turn_private TO screen_turn_runtime;

-- A flag is not a Canvas grant. Assets uses the assistant rollout independently
-- of editor_enabled / canvases membership. Project just one boolean to the
-- CURRENT verified, licensed actor, not the protected configuration row.
CREATE FUNCTION screen_turn_private.assistant_rollout(s uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT EXISTS(SELECT FROM public.canvas_site_features f WHERE f.site_id=s AND f.assistant_enabled);
$$;
REVOKE ALL ON FUNCTION screen_turn_private.assistant_rollout(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION screen_turn_private.assistant_rollout(uuid) TO screen_turn_runtime;
CREATE FUNCTION public.read_screen_assistant_features(p_site_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET row_security=on SET search_path='' AS $$
DECLARE sc jsonb:=public.workspace_screen_scope_before_canvas(p_site_id);
BEGIN
  RETURN jsonb_build_object('assistant',coalesce(auth.uid() IS NOT NULL AND auth.jwt()->>'role'='authenticated'
    AND coalesce(auth.jwt()->>'is_anonymous','false')='false' AND sc->>'actor_id'=auth.uid()::text AND sc->>'site_id'=p_site_id::text
    AND sc->'location_restricted'='false'::jsonb AND public.user_can(p_site_id,'select') IS TRUE
    AND public.current_user_has_site_location_restrictions(p_site_id) IS FALSE
    AND EXISTS(SELECT FROM public.sites s WHERE s.id=p_site_id AND s.archived_at IS NULL AND (s.user_id=auth.uid() OR EXISTS(
      SELECT FROM public.site_members m WHERE m.site_id=s.id AND m.user_id=auth.uid() AND m.status='active' AND NOT m.license_suspended
        AND public.site_member_has_effective_license(m.id) IS TRUE)))
    AND (sc->>'role' IN ('owner','admin') OR NOT ((sc->'blocked_screens') ?| ARRAY['aiWorkspace','robots']))
    AND screen_turn_private.assistant_rollout(p_site_id),false));
END; $$;

CREATE FUNCTION screen_turn_private.check_host(s uuid,i uuid,n uuid,sk text,rid uuid,v integer,bound boolean,observing boolean DEFAULT false) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE uid uuid:=auth.uid(); sc jsonb:=public.read_workspace_screen_scope(s); denied jsonb;
BEGIN
  IF current_setting('transaction_isolation')<>'read committed' OR uid IS NULL OR
    (auth.jwt()->>'role') IS DISTINCT FROM 'authenticated' OR auth.jwt()->>'is_anonymous'='true' OR
    (sc->>'actor_id') IS DISTINCT FROM uid::text OR (sc->>'site_id') IS DISTINCT FROM s::text OR
    (sc->'location_restricted') IS DISTINCT FROM 'false'::jsonb OR
    (CASE WHEN sk='assets' THEN public.read_screen_assistant_features(s) ELSE public.read_canvas_features(s) END->'assistant') IS DISTINCT FROM 'true'::jsonb THEN RAISE insufficient_privilege; END IF;
  denied:=CASE WHEN sc->>'role' IN ('admin','owner') THEN '[]'::jsonb ELSE sc->'blocked_screens' END;
  IF jsonb_typeof(denied) IS DISTINCT FROM 'array' OR denied ?| ARRAY['aiWorkspace','robots',sk] OR
    sk IS NULL OR sk NOT IN ('canvases','contentCreator','assets','collection') OR (sk='contentCreator')<>(n IS NOT NULL) OR
    rid IS NULL OR (i IS NULL AND (bound OR n IS NOT NULL)) THEN RAISE insufficient_privilege; END IF;
  IF i IS NOT NULL AND NOT EXISTS(SELECT FROM public.remote_instances r WHERE r.id=i AND r.site_id=s AND NOT r.is_archived
    AND public.instance_row_access(r.site_id,r.user_id,r.created_by) IS TRUE) THEN
    RAISE insufficient_privilege; END IF;
  IF sk='assets' THEN
    IF v IS NOT NULL OR NOT EXISTS(SELECT FROM public.assets WHERE site_id=s AND id=rid) THEN RAISE insufficient_privilege; END IF;
  ELSIF sk='collection' THEN
    IF v IS NOT NULL OR rid<>s OR denied ? 'canvases' THEN RAISE insufficient_privilege; END IF;
  ELSIF denied ? 'canvases' OR NOT EXISTS(SELECT FROM public.canvas_versions cv JOIN public.canvases c ON (c.site_id,c.id)=(cv.site_id,cv.canvas_id)
    WHERE (cv.site_id,cv.canvas_id,cv.version)=(s,rid,v) AND c.archived_at IS NULL) THEN RAISE insufficient_privilege;
  END IF;
  IF n IS NOT NULL THEN
    IF NOT EXISTS(SELECT FROM public.instance_nodes d WHERE (d.site_id,d.instance_id,d.id)=(s,i,n)
      AND (observing OR (d.type='generate-canvas' AND d.settings->'canvas_target' @> jsonb_build_object('canvas_id',rid,'base_version',v))))
      THEN RAISE insufficient_privilege; END IF;
  ELSIF bound AND NOT EXISTS(SELECT FROM screen_turn_private.bindings b WHERE
    (b.site_id,b.actor,b.instance_id,b.screen,b.resource_id)=(s,uid,i,sk,rid)) THEN RAISE insufficient_privilege; END IF;
END; $$;

CREATE FUNCTION screen_turn_private.check_assets(s uuid,refs uuid[]) RETURNS void
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $$
DECLARE sc jsonb;
BEGIN
  IF refs IS NULL OR cardinality(refs)>16 OR array_position(refs,NULL) IS NOT NULL THEN RAISE invalid_parameter_value; END IF;
  IF cardinality(refs)=0 THEN RETURN; END IF;
  sc:=public.read_workspace_screen_scope(s);
  IF sc IS NULL OR (sc->>'role' NOT IN ('owner','admin') AND (sc->'blocked_screens') ? 'assets') OR EXISTS(
    SELECT FROM unnest(refs) a(id) WHERE NOT EXISTS(SELECT FROM public.assets x WHERE x.site_id=s AND x.id=a.id)) THEN RAISE insufficient_privilege; END IF;
END; $$;

CREATE FUNCTION public.admit_screen_turn(p_site_id uuid,p_instance_id uuid,p_node_id uuid,p_request_id uuid,
  p_screen text,p_resource_id uuid,p_version integer,p_read_only boolean,p_fingerprint text,p_owner_hash text,p_asset_refs uuid[],
  p_node_run_updated_at timestamptz,p_run_prompt_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET row_security=on SET search_path='' SET lock_timeout='3s' AS $$
DECLARE t screen_turn_private.turns; i uuid:=p_instance_id; actor_id uuid:=auth.uid(); replay boolean:=false;
BEGIN
  IF actor_id IS NULL THEN RAISE insufficient_privilege; END IF;
  -- Serialize before allocating either first-send row. An instance disappearing
  -- must not delete the request tombstone or authorize another paid dispatch.
  PERFORM pg_advisory_xact_lock(hashtextextended(concat(p_site_id,':',actor_id),39154));
  SELECT * INTO t FROM screen_turn_private.turns WHERE (site_id,actor,request_id)=(p_site_id,actor_id,p_request_id);
  IF FOUND THEN
    IF (t.fingerprint,t.read_only,t.node_id,t.screen,t.resource_id,t.version,t.node_run_updated_at,t.owner_hash,t.asset_refs) IS DISTINCT FROM
      (p_fingerprint,p_read_only,p_node_id,p_screen,p_resource_id,p_version,p_node_run_updated_at,p_owner_hash,p_asset_refs) OR (i IS NOT NULL AND t.instance_id<>i) THEN
      RETURN jsonb_build_object('error',jsonb_build_object('code','operation_mismatch')); END IF;
    i:=t.instance_id; replay:=true;
  ELSE
    PERFORM screen_turn_private.check_host(p_site_id,i,p_node_id,p_screen,p_resource_id,p_version,false);
    IF (p_node_run_updated_at IS NULL)<>(p_run_prompt_hash IS NULL) THEN RAISE invalid_parameter_value; END IF;
    IF p_node_run_updated_at IS NOT NULL THEN
      IF p_screen<>'contentCreator' OR p_read_only OR NOT isfinite(p_node_run_updated_at) OR NOT canvas_private.can_row(p_site_id,p_resource_id,'update') THEN RAISE insufficient_privilege; END IF;
      -- A card can be removed/recreated. The timestamp is a write-once Run
      -- precondition, not authority to adopt some other row or old snapshot.
      PERFORM FROM public.instance_nodes d WHERE (d.site_id,d.instance_id,d.id)=(p_site_id,i,p_node_id)
        AND d.type='generate-canvas' AND d.settings->'canvas_target' @> jsonb_build_object('canvas_id',p_resource_id,'base_version',p_version)
        AND d.updated_at=p_node_run_updated_at AND d.status IN ('pending','failed') AND d.result='{}'::jsonb
        AND jsonb_typeof(d.prompt->'text')='string' AND encode(sha256(convert_to(d.prompt->>'text','UTF8')),'hex')=p_run_prompt_hash FOR SHARE;
      IF NOT FOUND THEN RETURN jsonb_build_object('error',jsonb_build_object('code','stale_selection')); END IF;
    END IF;
    IF (SELECT count(*) FROM (SELECT 1 FROM screen_turn_private.turns WHERE site_id=p_site_id AND actor=actor_id LIMIT 20000) q)>=20000 OR
      (SELECT count(*) FROM screen_turn_private.turns WHERE site_id=p_site_id AND actor=actor_id AND started_at>now()-interval '1 minute')>=12 THEN
      RETURN jsonb_build_object('error',jsonb_build_object('code','quota_exceeded')); END IF;
    IF NOT p_read_only AND p_screen IN ('canvases','contentCreator') AND EXISTS(SELECT FROM public.canvases c
      WHERE (c.site_id,c.id)=(p_site_id,p_resource_id) AND (c.archived_at IS NOT NULL OR c.head_version<>p_version)) THEN
      RETURN jsonb_build_object('error',jsonb_build_object('code','stale_selection')); END IF;
    IF i IS NULL THEN
      INSERT INTO public.remote_instances(site_id,user_id,created_by,name,instance_type,status,timeout_hours)
        VALUES(p_site_id,actor_id,actor_id,'Screen conversation','ubuntu','uninstantiated',1) RETURNING id INTO i;
      INSERT INTO screen_turn_private.bindings VALUES(p_site_id,actor_id,i,p_screen,p_resource_id);
    END IF;
    INSERT INTO screen_turn_private.turns(site_id,actor,request_id,instance_id,node_id,screen,resource_id,version,read_only,fingerprint,owner_hash,asset_refs,node_run_updated_at)
      VALUES(p_site_id,actor_id,p_request_id,i,p_node_id,p_screen,p_resource_id,p_version,p_read_only,p_fingerprint,p_owner_hash,p_asset_refs,p_node_run_updated_at)
      ON CONFLICT (site_id,instance_id,node_id,node_run_updated_at) WHERE node_run_updated_at IS NOT NULL DO NOTHING;
    IF NOT FOUND THEN RETURN jsonb_build_object('error',jsonb_build_object('code','operation_mismatch')); END IF;
  END IF;
  PERFORM screen_turn_private.check_host(p_site_id,i,p_node_id,p_screen,p_resource_id,p_version,true,replay);
  PERFORM screen_turn_private.check_assets(p_site_id,p_asset_refs);
  RETURN jsonb_build_object('replayed',replay,'instance_id',i);
END; $$;

CREATE FUNCTION public.inspect_screen_turn(p_site_id uuid,p_request_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET row_security=on SET search_path='' AS $$
DECLARE t screen_turn_private.turns; op uuid; receipt jsonb; phase text;
BEGIN
  SELECT * INTO STRICT t FROM screen_turn_private.turns WHERE (site_id,actor,request_id)=(p_site_id,auth.uid(),p_request_id);
  PERFORM screen_turn_private.check_host(t.site_id,t.instance_id,t.node_id,t.screen,t.resource_id,t.version,true);
  PERFORM screen_turn_private.check_assets(t.site_id,t.asset_refs);
  IF t.node_run_updated_at IS NOT NULL AND NOT EXISTS(SELECT FROM public.instance_nodes d WHERE (d.site_id,d.instance_id,d.id,d.updated_at)=
      (t.site_id,t.instance_id,t.node_id,t.node_run_updated_at)) THEN RAISE insufficient_privilege; END IF;
  SELECT x.status INTO phase FROM screen_turn_private.terminals x WHERE (x.site_id,x.actor,x.request_id)=(t.site_id,t.actor,t.request_id);
  SELECT operation_id INTO op FROM screen_turn_private.effects WHERE (site_id,actor,request_id)=(t.site_id,t.actor,t.request_id) ORDER BY step DESC LIMIT 1;
  IF FOUND THEN receipt:=public.canvas_operation(t.site_id,op); END IF;
  RETURN jsonb_build_object('instance_id',t.instance_id,'node_id',t.node_id,'fingerprint',t.fingerprint,'receipt',receipt,
    'status',coalesce(phase,CASE WHEN t.started_at<now()-interval '5 minutes' THEN 'unknown' ELSE 'running' END));
END; $$;

-- Only a lock helper; no general elevated lookup, mutations or resource reads.
-- Users have no UPDATE privilege on rollout flags, even for SELECT FOR SHARE.
CREATE FUNCTION screen_turn_private.lock_rollout(s uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF (public.read_canvas_features(s)->'assistant') IS DISTINCT FROM 'true'::jsonb THEN RAISE insufficient_privilege; END IF;
  PERFORM FROM public.canvas_site_features WHERE site_id=s AND editor_enabled AND assistant_enabled FOR SHARE;
  IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
END; $$;

CREATE FUNCTION public.write_screen_canvas(p_site_id uuid,p_request_id uuid,p_step integer,p_operation_id uuid,p_command jsonb,p_owner text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET row_security=on SET search_path='' SET lock_timeout='3s' AS $$
DECLARE t screen_turn_private.turns; state jsonb; v integer; outp jsonb; old uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(concat(p_site_id,':',auth.uid(),':',p_request_id),91074));
  SELECT * INTO STRICT t FROM screen_turn_private.turns WHERE (site_id,actor,request_id)=(p_site_id,auth.uid(),p_request_id);
  IF t.owner_hash IS DISTINCT FROM encode(sha256(convert_to(p_owner,'UTF8')),'hex') OR EXISTS(
    SELECT FROM screen_turn_private.terminals x WHERE (x.site_id,x.actor,x.request_id)=(t.site_id,t.actor,t.request_id)) THEN RAISE insufficient_privilege; END IF;
  IF t.read_only OR t.started_at<now()-interval '5 minutes' OR t.screen NOT IN ('canvases','contentCreator','collection') OR
    (t.screen<>'collection' AND (coalesce(p_command->>'action','') NOT IN ('patch','replace') OR p_command->>'canvas_id' IS DISTINCT FROM t.resource_id::text)) OR
    (t.screen='collection' AND coalesce(p_command->>'action','') NOT IN ('patch','replace','create','restore_version','clone_version')) OR
    p_operation_id IS NULL OR p_step IS NULL OR p_step NOT BETWEEN 1 AND 10 THEN RAISE insufficient_privilege; END IF;
  PERFORM FROM public.remote_instances WHERE id=t.instance_id AND site_id=t.site_id AND NOT is_archived FOR SHARE;
  IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  IF t.node_id IS NOT NULL THEN
    PERFORM FROM public.instance_nodes WHERE id=t.node_id AND instance_id=t.instance_id AND site_id=t.site_id FOR SHARE;
    IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  END IF;
  PERFORM screen_turn_private.lock_rollout(p_site_id);
  state:=public.inspect_screen_turn(p_site_id,p_request_id);
  SELECT operation_id INTO old FROM screen_turn_private.effects WHERE (site_id,actor,request_id,step)=(p_site_id,auth.uid(),p_request_id,p_step);
  IF FOUND THEN
    IF old<>p_operation_id THEN RAISE invalid_parameter_value; END IF;
    RETURN public.canvas_command(p_site_id,old,p_command);
  END IF;
  IF EXISTS(SELECT FROM screen_turn_private.effects WHERE (site_id,actor,request_id)=(p_site_id,auth.uid(),p_request_id) AND step>=p_step) OR
    (t.screen<>'collection' AND state->'receipt' <> 'null'::jsonb AND (state#>>'{receipt,saved}' IS DISTINCT FROM 'true' OR state#>>'{receipt,canvas_id}' IS DISTINCT FROM t.resource_id::text))
    THEN RAISE insufficient_privilege; END IF;
  v:=coalesce((state#>>'{receipt,version}')::integer,t.version);
  IF t.screen<>'collection' AND (p_command->>'expected_version')::integer IS DISTINCT FROM v THEN RAISE invalid_parameter_value; END IF;
  outp:=public.canvas_command(p_site_id,p_operation_id,p_command);
  IF outp->'saved'='true'::jsonb THEN INSERT INTO screen_turn_private.effects VALUES(p_site_id,auth.uid(),p_request_id,p_step,p_operation_id); END IF;
  RETURN outp;
END; $$;
-- Only a live execution, never a browser replay or recovery reader, may finish
-- its turn. Terminal transitions and Canvas effects serialize on the SAME key.
CREATE FUNCTION public.finish_screen_turn(p_site_id uuid,p_request_id uuid,p_owner text,p_status text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET row_security=on SET search_path='' SET lock_timeout='3s' AS $$
DECLARE t screen_turn_private.turns; prior text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(concat(p_site_id,':',auth.uid(),':',p_request_id),91074));
  SELECT * INTO STRICT t FROM screen_turn_private.turns WHERE (site_id,actor,request_id)=(p_site_id,auth.uid(),p_request_id);
  IF t.owner_hash IS DISTINCT FROM encode(sha256(convert_to(p_owner,'UTF8')),'hex') OR p_status IS NULL OR p_status NOT IN ('completed','failed','unknown') THEN
    RAISE insufficient_privilege; END IF;
  PERFORM screen_turn_private.check_host(t.site_id,t.instance_id,t.node_id,t.screen,t.resource_id,t.version,true,p_status<>'completed');
  SELECT x.status INTO prior FROM screen_turn_private.terminals x WHERE (x.site_id,x.actor,x.request_id)=(p_site_id,auth.uid(),p_request_id);
  IF FOUND THEN RETURN prior=p_status; END IF;
  IF p_status='completed' AND (public.inspect_screen_turn(p_site_id,p_request_id)->>'status') IS DISTINCT FROM 'running' THEN RAISE insufficient_privilege; END IF;
  INSERT INTO screen_turn_private.terminals(site_id,actor,request_id,status) VALUES(p_site_id,auth.uid(),p_request_id,p_status);
  RETURN true;
END; $$;

-- Read only, actor-scoped lookup. Recheck BOTH the current node/instance and
-- the original immutable resource (not today's node target). No private model
-- output is stored/replayed. A receipt alone is never completion evidence.
CREATE FUNCTION public.observe_screen_turn(p_site_id uuid,p_request_id uuid,p_instance_id uuid,p_node_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET row_security=on SET search_path='' AS $$
DECLARE t screen_turn_private.turns; final_status text; receipt jsonb; op uuid;
BEGIN
  SELECT * INTO t FROM screen_turn_private.turns WHERE (site_id,actor,request_id)=(p_site_id,auth.uid(),p_request_id);
  IF NOT FOUND OR t.node_id IS DISTINCT FROM p_node_id OR (p_instance_id IS NOT NULL AND t.instance_id<>p_instance_id)
    OR (p_node_id IS NOT NULL AND p_instance_id IS NULL) THEN RAISE insufficient_privilege; END IF;
  PERFORM screen_turn_private.check_host(t.site_id,t.instance_id,t.node_id,t.screen,t.resource_id,t.version,true,true);
  PERFORM screen_turn_private.check_assets(t.site_id,t.asset_refs);
  SELECT operation_id INTO op FROM screen_turn_private.effects WHERE (site_id,actor,request_id)=(t.site_id,t.actor,t.request_id) ORDER BY step DESC LIMIT 1;
  IF FOUND THEN
    receipt:=public.canvas_operation(t.site_id,op);
    IF receipt->'saved' IS DISTINCT FROM 'true'::jsonb OR NOT EXISTS(SELECT FROM public.canvases c JOIN public.canvas_versions cv
      ON (cv.site_id,cv.canvas_id)=(c.site_id,c.id) WHERE (c.site_id,c.id,cv.version)=(t.site_id,(receipt->>'canvas_id')::uuid,(receipt->>'version')::integer)
      AND c.archived_at IS NULL) THEN RAISE insufficient_privilege; END IF;
  END IF;
  SELECT x.status INTO final_status FROM screen_turn_private.terminals x WHERE (x.site_id,x.actor,x.request_id)=(t.site_id,t.actor,t.request_id);
  IF final_status='failed' AND receipt IS NOT NULL THEN final_status:='failed_after_write'; END IF;
  RETURN jsonb_build_object('status',coalesce(final_status,CASE WHEN t.started_at<now()-interval '5 minutes' THEN 'unknown' ELSE 'running' END),
    'instance_id',t.instance_id,'node_id',t.node_id,'request_id',t.request_id,'receipt',receipt,'screen',t.screen,'resource_id',t.resource_id,
    'version',t.version,'read_only',t.read_only,'fingerprint',t.fingerprint,'owner_hash',t.owner_hash,'node_run_updated_at',t.node_run_updated_at);
END; $$;

-- A bounded metadata history of this exact surface. Never return even a
-- request ID for a turn with a revoked selected asset or receipt target.
CREATE FUNCTION public.screen_turn_history(p_site_id uuid,p_instance_id uuid,p_node_id uuid,p_screen text,p_resource_id uuid,p_version integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET row_security=on SET search_path='' AS $$
DECLARE req uuid; item jsonb; items jsonb:='[]';
BEGIN
  PERFORM screen_turn_private.check_host(p_site_id,p_instance_id,p_node_id,p_screen,p_resource_id,p_version,true,true);
  FOR req IN SELECT t.request_id FROM screen_turn_private.turns t WHERE (t.site_id,t.actor,t.instance_id,t.screen,t.resource_id)=
    (p_site_id,auth.uid(),p_instance_id,p_screen,p_resource_id) AND t.node_id IS NOT DISTINCT FROM p_node_id AND t.version IS NOT DISTINCT FROM p_version
    ORDER BY t.started_at DESC LIMIT 20 LOOP
    BEGIN
      item:=public.observe_screen_turn(p_site_id,req,p_instance_id,p_node_id);
      items:=items||jsonb_build_array(item);
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  END LOOP;
  RETURN items;
END; $$;

REVOKE ALL ON FUNCTION screen_turn_private.check_assets(uuid,uuid[]),screen_turn_private.check_host(uuid,uuid,uuid,text,uuid,integer,boolean,boolean),screen_turn_private.lock_rollout(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION screen_turn_private.check_assets(uuid,uuid[]),screen_turn_private.check_host(uuid,uuid,uuid,text,uuid,integer,boolean,boolean),screen_turn_private.lock_rollout(uuid) TO screen_turn_runtime;
GRANT CREATE ON SCHEMA public TO screen_turn_runtime;
DO $$ DECLARE f regprocedure; BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.screen_turn_history(uuid,uuid,uuid,text,uuid,integer)'::regprocedure,'public.observe_screen_turn(uuid,uuid,uuid,uuid)',
    'public.finish_screen_turn(uuid,uuid,text,text)','public.read_screen_assistant_features(uuid)','public.inspect_screen_turn(uuid,uuid)',
    'public.admit_screen_turn(uuid,uuid,uuid,uuid,text,uuid,integer,boolean,text,text,uuid[],timestamptz,text)',
    'public.write_screen_canvas(uuid,uuid,integer,uuid,jsonb,text)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO screen_turn_runtime',f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,anon,authenticated,service_role',f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated',f);
  END LOOP;
END; $$;
REVOKE CREATE ON SCHEMA public FROM screen_turn_runtime;

-- Browser-provided timestamps are never authority. In particular a card
-- edited away and back still invalidates a previously admitted Run's CAS.
CREATE FUNCTION screen_turn_private.advance_canvas_node_clock() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
  NEW.updated_at:=CASE WHEN TG_OP='INSERT' THEN clock_timestamp() ELSE greatest(clock_timestamp(),OLD.updated_at+interval '1 microsecond') END;
  RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION screen_turn_private.advance_canvas_node_clock() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER canvas_node_birth_clock BEFORE INSERT ON public.instance_nodes FOR EACH ROW
  WHEN (NEW.type='generate-canvas') EXECUTE FUNCTION screen_turn_private.advance_canvas_node_clock();
CREATE TRIGGER canvas_node_run_clock BEFORE UPDATE ON public.instance_nodes FOR EACH ROW
  WHEN (OLD.type='generate-canvas' OR NEW.type='generate-canvas') EXECUTE FUNCTION screen_turn_private.advance_canvas_node_clock();
-- Generic-route preflight must not race a node retarget. This existing host
-- writes trusted actions with its existing rights; the trigger adds no rights.
-- The updated generic host includes this column on node INSERTs only: an old
-- database with no guard installed cannot accept a new node action by mistake.
CREATE FUNCTION screen_turn_private.guard_generic_node() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE kind text;
BEGIN
  SELECT d.type INTO kind FROM public.instance_nodes d
    WHERE (d.id,d.instance_id,d.site_id)=((NEW.details->>'instance_node_id')::uuid,NEW.instance_id,NEW.site_id) FOR SHARE;
  IF kind IS NULL THEN RAISE EXCEPTION 'generic_node_unavailable'; END IF;
  IF kind='generate-canvas' THEN RAISE EXCEPTION 'screen_node_required'; END IF;
  NEW.generic_node_checked:=true;
  RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION screen_turn_private.guard_generic_node() FROM PUBLIC,anon,authenticated,service_role;
-- Keep the exclusive lock at the end of this transaction; validate old logs separately.
ALTER TABLE public.instance_logs
  ADD COLUMN generic_node_checked boolean,
  ADD CONSTRAINT instance_logs_generic_node_checked_check
    CHECK (generic_node_checked IS TRUE OR generic_node_checked IS NULL) NOT VALID;
CREATE TRIGGER screen_assistant_generic_node BEFORE INSERT ON public.instance_logs FOR EACH ROW
  WHEN (NEW.log_type='user_action' AND NEW.trusted_user_action IS TRUE AND NEW.details->>'prompt_source'='assistant_route'
    AND NEW.details->>'instance_node_id' IS NOT NULL) EXECUTE FUNCTION screen_turn_private.guard_generic_node();
NOTIFY pgrst,'reload schema';
COMMIT;
