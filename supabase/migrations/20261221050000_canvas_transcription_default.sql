BEGIN;
SET LOCAL lock_timeout='5s';

-- Live, confirmed speech is available without enrollment. Do not turn on
-- evidence reads, analysis jobs or the independent Assets assistant.
CREATE OR REPLACE FUNCTION public.read_canvas_features(p_site_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
  SELECT CASE WHEN canvas_private.site_visible(p_site_id) THEN
    jsonb_build_object('editor',true,'assistant',coalesce(f.assistant_enabled,true),
      'media',coalesce(f.media_enabled,false),
      'transcription',coalesce(f.assistant_enabled AND f.media_enabled,true))
    ELSE '{"editor":false,"assistant":false,"media":false,"transcription":false}'::jsonb END
  FROM (VALUES (p_site_id)) AS requested(site_id) LEFT JOIN public.canvas_site_features f USING(site_id);
$$;

CREATE OR REPLACE FUNCTION public.inspect_native_canvas(p_site_id uuid,p_instance_id uuid,p_action_id uuid,p_owner text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET row_security=on SET search_path='' AS $$
DECLARE sc jsonb:=screen_turn_private.native_scope(p_site_id,p_instance_id,p_action_id,p_owner,false);
BEGIN
  RETURN sc || jsonb_build_object('transcription', sc->'assets'='true'::jsonb AND
    public.read_canvas_features(p_site_id)->'transcription'='true'::jsonb);
END; $$;

-- A single operator-approved deployment and per-site daily ceiling for
-- interactive speech only. No site policy or worker profile is synthesized.
CREATE TABLE canvas_private.live_speech_default (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  model text NOT NULL CHECK(model ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  daily_windows integer NOT NULL CHECK(daily_windows BETWEEN 1 AND 240),
  expires_at timestamptz NOT NULL CHECK(isfinite(expires_at))
);
ALTER TABLE canvas_private.live_speech_default ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON canvas_private.live_speech_default FROM PUBLIC,anon,authenticated,service_role,screen_turn_runtime;

-- Serialize insertion of the first site override with the shared rollout
-- lock already taken by native_scope(...,true). Existing rows use FOR SHARE.
CREATE TRIGGER canvas_first_media_policy BEFORE INSERT OR UPDATE OF site_id ON canvas_private.media_policies
  FOR EACH ROW EXECUTE FUNCTION screen_turn_private.fence_first_canvas_setting();

CREATE OR REPLACE FUNCTION canvas_private.charge_live_speech(s uuid,a uuid,model_name text,n integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE lim integer; op uuid; bill jsonb; today date:=(clock_timestamp() AT TIME ZONE 'UTC')::date;
BEGIN
  IF n IS NULL OR n NOT BETWEEN 1 AND 4 OR NOT canvas_private.is_request_actor(auth.uid()) THEN RAISE insufficient_privilege; END IF;
  -- Even an expired, mismatched or customer-funded override blocks fallback.
  SELECT CASE WHEN payer='platform' AND model=model_name AND expires_at>clock_timestamp() THEN daily_windows END
    INTO lim FROM canvas_private.media_policies WHERE site_id=s FOR SHARE;
  IF NOT FOUND THEN
    SELECT daily_windows INTO lim FROM canvas_private.live_speech_default
      WHERE model=model_name AND expires_at>clock_timestamp() FOR SHARE;
  END IF;
  IF lim IS NULL OR EXISTS(SELECT FROM public.openrouter_customer_connections WHERE site_id=s AND selected) THEN
    RETURN canvas_private.failure('transcription_disabled'); END IF;
  INSERT INTO canvas_private.media_spend(site_id,day,windows) VALUES(s,today,0) ON CONFLICT DO NOTHING;
  PERFORM FROM canvas_private.media_spend WHERE site_id=s AND day=today AND windows+n<=lim FOR UPDATE;
  IF NOT FOUND THEN RETURN canvas_private.failure('quota_exceeded'); END IF;
  INSERT INTO canvas_private.live_speech_dispatches(action_id,site_id,windows) VALUES(a,s,n)
    ON CONFLICT(action_id) DO NOTHING RETURNING operation_id INTO op;
  IF op IS NULL THEN RETURN canvas_private.failure('transcription_unconfirmed'); END IF;
  bill:=public.deduct_credits(s,0.1::numeric*n,'audio_transcription','Canvas timed transcription',jsonb_build_object('operation_id',op));
  IF bill->'success' IS DISTINCT FROM 'true'::jsonb THEN
    DELETE FROM canvas_private.live_speech_dispatches WHERE operation_id=op;
    RETURN canvas_private.failure('insufficient_credits');
  END IF;
  UPDATE canvas_private.media_spend SET windows=windows+n WHERE site_id=s AND day=today;
  RETURN jsonb_build_object('dispatch',true,'operation_id',op);
END; $$;

CREATE OR REPLACE FUNCTION public.begin_native_canvas_speech(p_site_id uuid,p_instance_id uuid,p_action_id uuid,p_owner text,
  p_canvas_id uuid,p_version integer,p_source jsonb,p_model text,p_duration_ms integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET row_security=on SET search_path='' SET lock_timeout='3s' AS $$
DECLARE sc jsonb; snap jsonb; asset uuid; marker text;
BEGIN
  sc:=screen_turn_private.native_scope(p_site_id,p_instance_id,p_action_id,p_owner,true);
  IF sc->'assets' IS DISTINCT FROM 'true'::jsonb OR public.read_canvas_features(p_site_id)->'transcription' IS DISTINCT FROM 'true'::jsonb
    OR p_duration_ms IS NULL OR p_duration_ms NOT BETWEEN 1 AND 120000
    OR p_version IS NULL OR p_source IS NULL OR p_model IS NULL THEN RAISE insufficient_privilege; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('canvas-command:'||p_site_id::text,24000));
  snap:=public.canvas_snapshot(p_site_id,p_canvas_id,p_version);
  IF snap#>'{permissions,update}' IS DISTINCT FROM 'true'::jsonb OR snap->'head_version' IS DISTINCT FROM to_jsonb(p_version)
    OR snap->'archived_at' IS DISTINCT FROM 'null'::jsonb THEN RAISE insufficient_privilege; END IF;
  asset:=(p_source->>'id')::uuid;
  marker:='data-workspace-video="'||asset::text||':'||(p_source->>'digest')||'"';
  IF asset IS NULL OR marker IS NULL OR strpos(snap->>'html',marker)=0 OR
    public.canvas_workspace_videos(p_site_id,ARRAY[asset]) IS DISTINCT FROM jsonb_build_array(p_source)
    THEN RAISE insufficient_privilege; END IF;
  RETURN canvas_private.charge_live_speech(p_site_id,p_action_id,p_model,(p_duration_ms+29999)/30000);
END; $$;
NOTIFY pgrst,'reload schema';
COMMIT;