BEGIN;
SET LOCAL lock_timeout='5s';
-- A user can admit a screen turn directly with a chosen owner hash. That
-- alone must never authorize a debit. The API can attest one exact grant,
-- but only the original user under RLS can spend it.
CREATE ROLE canvas_speech_issuer NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS;
GRANT canvas_speech_issuer TO authenticator;
GRANT USAGE ON SCHEMA public TO canvas_speech_issuer;
CREATE TABLE screen_turn_private.speech_permits (
  site_id uuid NOT NULL, actor uuid NOT NULL, request_id uuid NOT NULL,
  grant_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(), digest text NOT NULL,
  PRIMARY KEY(site_id,actor,request_id),
  FOREIGN KEY(site_id,actor,request_id) REFERENCES screen_turn_private.turns ON DELETE CASCADE
);
ALTER TABLE screen_turn_private.speech_permits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON screen_turn_private.speech_permits FROM PUBLIC,anon,authenticated,service_role,canvas_speech_issuer;
GRANT SELECT ON screen_turn_private.speech_permits TO screen_turn_runtime;
CREATE POLICY own_permit ON screen_turn_private.speech_permits FOR SELECT TO screen_turn_runtime USING(actor=auth.uid());

CREATE FUNCTION public.authorize_canvas_card_speech(p_site_id uuid,p_actor uuid,p_request_id uuid,p_digest text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF p_digest IS NULL OR p_digest !~ '^[a-f0-9]{64}$' THEN RETURN false; END IF;
  INSERT INTO screen_turn_private.speech_permits(site_id,actor,request_id,digest)
    SELECT site_id,actor,request_id,p_digest FROM screen_turn_private.turns
    WHERE (site_id,actor,request_id)=(p_site_id,p_actor,p_request_id) AND screen='contentCreator'
      AND NOT read_only AND started_at>clock_timestamp()-interval '5 minutes' ON CONFLICT DO NOTHING;
  RETURN FOUND;
END; $$;
REVOKE ALL ON FUNCTION public.authorize_canvas_card_speech(uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.authorize_canvas_card_speech(uuid,uuid,uuid,text) TO canvas_speech_issuer;

CREATE FUNCTION public.begin_screen_canvas_speech(p_site_id uuid,p_request_id uuid,p_owner text,p_grant uuid,
  p_canvas_id uuid,p_version integer,p_source jsonb,p_model text,p_duration_ms integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET row_security=on SET search_path='' SET lock_timeout='3s' AS $$
DECLARE t screen_turn_private.turns; state jsonb; sc jsonb; snap jsonb; grant_id uuid; asset uuid; marker text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(concat(p_site_id,':',auth.uid(),':',p_request_id),91074));
  SELECT * INTO STRICT t FROM screen_turn_private.turns WHERE (site_id,actor,request_id)=(p_site_id,auth.uid(),p_request_id);
  IF t.screen<>'contentCreator' OR t.node_id IS NULL OR t.read_only OR cardinality(t.asset_refs)<>0 OR
     (t.resource_id,t.version) IS DISTINCT FROM (p_canvas_id,p_version) OR
     t.owner_hash IS DISTINCT FROM encode(sha256(convert_to(p_owner,'UTF8')),'hex') OR
     p_duration_ms IS NULL OR p_duration_ms NOT BETWEEN 1 AND 120000 OR p_model IS NULL OR p_source IS NULL THEN
    RAISE insufficient_privilege;
  END IF;
  SELECT p.grant_id INTO grant_id FROM screen_turn_private.speech_permits p
    WHERE (p.site_id,p.actor,p.request_id)=(t.site_id,t.actor,t.request_id)
    AND p.digest=encode(sha256(convert_to(p_grant::text,'UTF8')),'hex');
  IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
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
    (sc->>'role' NOT IN ('owner','admin') AND sc->'blocked_screens' ? 'assets') OR
    public.read_canvas_features(p_site_id)->'transcription' IS DISTINCT FROM 'true'::jsonb THEN RAISE insufficient_privilege; END IF;
  snap:=public.canvas_snapshot(p_site_id,p_canvas_id,p_version);
  asset:=(p_source->>'id')::uuid;
  marker:='data-workspace-video="'||asset::text||':'||(p_source->>'digest')||'"';
  IF snap#>'{permissions,update}' IS DISTINCT FROM 'true'::jsonb OR snap->'head_version' IS DISTINCT FROM to_jsonb(p_version)
    OR snap->'archived_at' IS DISTINCT FROM 'null'::jsonb OR asset IS NULL OR marker IS NULL OR strpos(snap->>'html',marker)=0
    OR public.canvas_workspace_videos(p_site_id,ARRAY[asset]) IS DISTINCT FROM jsonb_build_array(p_source)
    THEN RAISE insufficient_privilege; END IF;
  RETURN canvas_private.charge_live_speech(p_site_id,grant_id,p_model,(p_duration_ms+29999)/30000);
END; $$;
GRANT CREATE ON SCHEMA public TO screen_turn_runtime;
ALTER FUNCTION public.begin_screen_canvas_speech(uuid,uuid,text,uuid,uuid,integer,jsonb,text,integer) OWNER TO screen_turn_runtime;
REVOKE CREATE ON SCHEMA public FROM screen_turn_runtime;
REVOKE ALL ON FUNCTION public.begin_screen_canvas_speech(uuid,uuid,text,uuid,uuid,integer,jsonb,text,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.begin_screen_canvas_speech(uuid,uuid,text,uuid,uuid,integer,jsonb,text,integer) TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;
