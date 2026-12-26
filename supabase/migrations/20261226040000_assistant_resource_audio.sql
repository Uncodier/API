BEGIN;
SET LOCAL lock_timeout='5s';

-- Interactive tools use workspace access and row permissions. Background media
-- processing, existing evidence and the independent Assets host are unchanged.
CREATE OR REPLACE FUNCTION public.read_canvas_features(p_site_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
  SELECT CASE WHEN canvas_private.site_visible(p_site_id) THEN
    jsonb_build_object('editor',true,'assistant',true,'media',coalesce(f.media_enabled,false),'transcription',true)
    ELSE '{"editor":false,"assistant":false,"media":false,"transcription":false}'::jsonb END
  FROM (VALUES (p_site_id)) AS requested(site_id) LEFT JOIN public.canvas_site_features f USING(site_id);
$$;

-- Retire the SQL debit path. Old clients cannot accidentally debit before the
-- shared server-side CreditService, and new clients never use the old RPCs.
REVOKE EXECUTE ON FUNCTION public.begin_native_canvas_speech(uuid,uuid,uuid,text,uuid,integer,jsonb,text,integer),
  public.begin_screen_canvas_speech(uuid,uuid,text,uuid,uuid,integer,jsonb,text,integer) FROM authenticated;
REVOKE EXECUTE ON FUNCTION public.authorize_canvas_card_speech(uuid,uuid,uuid,text) FROM canvas_speech_issuer;
REVOKE EXECUTE ON FUNCTION canvas_private.charge_live_speech(uuid,uuid,text,integer) FROM screen_turn_runtime;

-- A claim can only prevent a replay. It neither spends credits nor authorizes
-- a provider call. The journal contains no private content or credentials.
CREATE FUNCTION canvas_private.claim_audio_once(s uuid,a uuid,n integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE op uuid;
BEGIN
  IF n IS NULL OR n NOT BETWEEN 1 AND 4 OR canvas_private.is_request_actor(auth.uid()) IS NOT TRUE THEN
    RAISE insufficient_privilege;
  END IF;
  INSERT INTO canvas_private.live_speech_dispatches(action_id,site_id,windows) VALUES(a,s,n)
    ON CONFLICT(action_id) DO NOTHING RETURNING operation_id INTO op;
  IF op IS NULL THEN RETURN canvas_private.failure('transcription_unconfirmed'); END IF;
  RETURN jsonb_build_object('claimed',true,'operation_id',op);
END; $$;
REVOKE ALL ON FUNCTION canvas_private.claim_audio_once(uuid,uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION canvas_private.claim_audio_once(uuid,uuid,integer) TO screen_turn_runtime;

CREATE FUNCTION public.claim_native_canvas_audio(p_site_id uuid,p_instance_id uuid,p_action_id uuid,p_owner text,
  p_canvas_id uuid,p_version integer,p_source jsonb,p_duration_ms integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET row_security=on SET search_path='' SET lock_timeout='3s' AS $$
DECLARE sc jsonb; snap jsonb; asset uuid; marker text;
BEGIN
  sc:=screen_turn_private.native_scope(p_site_id,p_instance_id,p_action_id,p_owner,true);
  IF sc->'assets' IS DISTINCT FROM 'true'::jsonb
    OR p_duration_ms IS NULL OR p_duration_ms NOT BETWEEN 1 AND 120000
    OR p_version IS NULL OR p_source IS NULL THEN RAISE insufficient_privilege; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('canvas-command:'||p_site_id::text,24000));
  snap:=public.canvas_snapshot(p_site_id,p_canvas_id,p_version);
  IF snap#>'{permissions,update}' IS DISTINCT FROM 'true'::jsonb OR snap->'head_version' IS DISTINCT FROM to_jsonb(p_version)
    OR snap->'archived_at' IS DISTINCT FROM 'null'::jsonb THEN RAISE insufficient_privilege; END IF;
  asset:=(p_source->>'id')::uuid;
  marker:='data-workspace-video="'||asset::text||':'||(p_source->>'digest')||'"';
  IF asset IS NULL OR marker IS NULL OR strpos(snap->>'html',marker)=0 OR
    public.canvas_workspace_videos(p_site_id,ARRAY[asset]) IS DISTINCT FROM jsonb_build_array(p_source)
    THEN RAISE insufficient_privilege; END IF;
  RETURN canvas_private.claim_audio_once(p_site_id,p_action_id,(p_duration_ms+29999)/30000);
END; $$;

CREATE FUNCTION public.claim_screen_canvas_audio(p_site_id uuid,p_request_id uuid,p_owner text,
  p_canvas_id uuid,p_version integer,p_source jsonb,p_duration_ms integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET row_security=on SET search_path='' SET lock_timeout='3s' AS $$
DECLARE t screen_turn_private.turns; state jsonb; sc jsonb; snap jsonb; action_key uuid; asset uuid; marker text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(concat(p_site_id,':',auth.uid(),':',p_request_id),91074));
  SELECT * INTO STRICT t FROM screen_turn_private.turns WHERE (site_id,actor,request_id)=(p_site_id,auth.uid(),p_request_id);
  IF t.screen<>'contentCreator' OR t.node_id IS NULL OR t.read_only OR cardinality(t.asset_refs)<>0 OR
     (t.resource_id,t.version) IS DISTINCT FROM (p_canvas_id,p_version) OR
     t.owner_hash IS DISTINCT FROM encode(sha256(convert_to(p_owner,'UTF8')),'hex') OR
     p_duration_ms IS NULL OR p_duration_ms NOT BETWEEN 1 AND 120000 OR p_source IS NULL THEN
    RAISE insufficient_privilege;
  END IF;
  -- Scope browser request IDs by site and actor, separate from native actions.
  action_key:=left(encode(sha256(convert_to(concat('card-audio:',t.site_id,':',t.actor,':',t.request_id),'UTF8')),'hex'),32)::uuid;
  -- A pre-migration permit may already have funded this exact request.
  IF EXISTS(SELECT FROM screen_turn_private.speech_permits p
    WHERE (p.site_id,p.actor,p.request_id)=(t.site_id,t.actor,t.request_id)) THEN RAISE insufficient_privilege; END IF;
  PERFORM FROM public.remote_instances WHERE id=t.instance_id AND site_id=t.site_id AND NOT is_archived FOR SHARE;
  IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  PERFORM FROM public.instance_nodes WHERE id=t.node_id AND instance_id=t.instance_id AND site_id=t.site_id FOR SHARE;
  IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  PERFORM screen_turn_private.lock_rollout(t.site_id);
  PERFORM pg_advisory_xact_lock(hashtextextended('canvas-command:'||p_site_id::text,24000));
  state:=public.inspect_screen_turn(p_site_id,p_request_id);
  sc:=public.read_workspace_screen_scope(p_site_id);
  IF state->>'status' IS DISTINCT FROM 'running' OR state->'receipt' IS DISTINCT FROM 'null'::jsonb OR
    t.started_at<clock_timestamp()-interval '5 minutes' OR
    (sc->>'role' NOT IN ('owner','admin') AND sc->'blocked_screens' ? 'assets') THEN RAISE insufficient_privilege; END IF;
  snap:=public.canvas_snapshot(p_site_id,p_canvas_id,p_version);
  asset:=(p_source->>'id')::uuid;
  marker:='data-workspace-video="'||asset::text||':'||(p_source->>'digest')||'"';
  IF snap#>'{permissions,update}' IS DISTINCT FROM 'true'::jsonb OR snap->'head_version' IS DISTINCT FROM to_jsonb(p_version)
    OR snap->'archived_at' IS DISTINCT FROM 'null'::jsonb OR asset IS NULL OR marker IS NULL OR strpos(snap->>'html',marker)=0
    OR public.canvas_workspace_videos(p_site_id,ARRAY[asset]) IS DISTINCT FROM jsonb_build_array(p_source)
    THEN RAISE insufficient_privilege; END IF;
  RETURN canvas_private.claim_audio_once(p_site_id,action_key,(p_duration_ms+29999)/30000);
END; $$;
GRANT CREATE ON SCHEMA public TO screen_turn_runtime;
ALTER FUNCTION public.claim_native_canvas_audio(uuid,uuid,uuid,text,uuid,integer,jsonb,integer) OWNER TO screen_turn_runtime;
ALTER FUNCTION public.claim_screen_canvas_audio(uuid,uuid,text,uuid,integer,jsonb,integer) OWNER TO screen_turn_runtime;
REVOKE CREATE ON SCHEMA public FROM screen_turn_runtime;
REVOKE ALL ON FUNCTION public.claim_native_canvas_audio(uuid,uuid,uuid,text,uuid,integer,jsonb,integer),
  public.claim_screen_canvas_audio(uuid,uuid,text,uuid,integer,jsonb,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.claim_native_canvas_audio(uuid,uuid,uuid,text,uuid,integer,jsonb,integer),
  public.claim_screen_canvas_audio(uuid,uuid,text,uuid,integer,jsonb,integer) TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;
