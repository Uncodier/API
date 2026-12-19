BEGIN;
SET LOCAL lock_timeout='5s';

-- No media or user credential in the debit journal. A lost reply consumes the
-- action: never issue another grant on replay, even if no captions were saved.
CREATE TABLE canvas_private.live_speech_dispatches (
  action_id uuid PRIMARY KEY, operation_id uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
  site_id uuid NOT NULL REFERENCES public.sites(id) ON DELETE CASCADE,
  windows integer NOT NULL CHECK (windows BETWEEN 1 AND 4), created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE canvas_private.live_speech_dispatches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON canvas_private.live_speech_dispatches FROM PUBLIC,anon,authenticated,service_role,screen_turn_runtime;

-- Only the existing non-login runtime can enter after locking the native turn.
CREATE FUNCTION canvas_private.charge_live_speech(s uuid,a uuid,model_name text,n integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE lim integer; op uuid; bill jsonb; today date:=(clock_timestamp() AT TIME ZONE 'UTC')::date;
BEGIN
  IF n IS NULL OR n NOT BETWEEN 1 AND 4 OR NOT canvas_private.is_request_actor(auth.uid()) THEN RAISE insufficient_privilege; END IF;
  SELECT daily_windows INTO lim FROM canvas_private.media_policies WHERE site_id=s AND payer='platform'
    AND model=model_name AND expires_at>clock_timestamp() FOR SHARE;
  IF NOT FOUND OR EXISTS(SELECT FROM public.openrouter_customer_connections WHERE site_id=s AND selected) THEN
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
REVOKE ALL ON FUNCTION canvas_private.charge_live_speech(uuid,uuid,text,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION canvas_private.charge_live_speech(uuid,uuid,text,integer) TO screen_turn_runtime;

-- The HTTP owner derives the source, duration and deployment from the verified
-- revision and decoded bytes, not a browser price or a model tool argument.
CREATE FUNCTION public.begin_native_canvas_speech(p_site_id uuid,p_instance_id uuid,p_action_id uuid,p_owner text,
  p_canvas_id uuid,p_version integer,p_source jsonb,p_model text,p_duration_ms integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET row_security=on SET search_path='' SET lock_timeout='3s' AS $$
DECLARE sc jsonb; snap jsonb; asset uuid; marker text;
BEGIN
  sc:=screen_turn_private.native_scope(p_site_id,p_instance_id,p_action_id,p_owner,true);
  IF sc->'media' IS DISTINCT FROM 'true'::jsonb OR p_duration_ms IS NULL OR p_duration_ms NOT BETWEEN 1 AND 120000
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
GRANT CREATE ON SCHEMA public TO screen_turn_runtime;
ALTER FUNCTION public.begin_native_canvas_speech(uuid,uuid,uuid,text,uuid,integer,jsonb,text,integer) OWNER TO screen_turn_runtime;
REVOKE CREATE ON SCHEMA public FROM screen_turn_runtime;
REVOKE ALL ON FUNCTION public.begin_native_canvas_speech(uuid,uuid,uuid,text,uuid,integer,jsonb,text,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.begin_native_canvas_speech(uuid,uuid,uuid,text,uuid,integer,jsonb,text,integer) TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;