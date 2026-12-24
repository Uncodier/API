BEGIN;
SET LOCAL lock_timeout = '5s';

-- Local AA candidate. Service-only, never instance history, embeddings or a
-- Realtime publication. Erasing the action also erases its closed batches.
CREATE SCHEMA IF NOT EXISTS assistant_history_private;
REVOKE ALL ON SCHEMA assistant_history_private FROM PUBLIC, anon, authenticated, service_role;
CREATE TABLE assistant_history_private.segments (
  action_id uuid NOT NULL REFERENCES public.instance_logs(id) ON DELETE CASCADE,
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  previous jsonb,
  closed_rows jsonb NOT NULL CHECK (jsonb_typeof(closed_rows) = 'array' AND jsonb_array_length(closed_rows) > 0),
  PRIMARY KEY (action_id,digest)
);
ALTER TABLE assistant_history_private.segments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON assistant_history_private.segments FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.commit_assistant_history_segment(
  p_action uuid,p_instance uuid,p_site uuid,p_user uuid,p_revision uuid,p_generation integer,
  p_turn uuid,p_details jsonb,p_rows jsonb
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE old_snapshot jsonb; updated jsonb := p_details->'assistant_recovery';
BEGIN
  SELECT details->'assistant_recovery' INTO old_snapshot FROM public.instance_logs
   WHERE (id,instance_id,site_id,user_id)=(p_action,p_instance,p_site,p_user)
     AND trusted_user_action AND log_type='user_action' AND details->>'status'='running'
     AND details#>>'{assistant_recovery,revision}'=p_revision::text
     AND details#>>'{assistant_recovery,respawnCount}'=p_generation::text
     AND details#>>'{assistant_recovery,turnId}' IS NOT DISTINCT FROM p_turn::text
     AND details#>>'{assistant_recovery,lease_token}' IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF (old_snapshot @> '{"version":1,"inFlight":true,"inFlightKind":"turn"}' AND
      p_details->>'status'='running' AND updated @> '{"version":1,"inFlight":false}' AND
      NOT (updated ?| ARRAY['turnId','inFlightKind','lease_token']) AND
      updated->'execution'=old_snapshot->'execution' AND updated->>'respawnCount'=p_generation::text AND
      updated->>'revision'<>p_revision::text AND jsonb_typeof(updated->'messages')='array' AND
      (updated#>>'{history,through}')::bigint=coalesce((old_snapshot#>>'{history,through}')::bigint,0)+jsonb_array_length(p_rows)
      AND octet_length(p_rows::text)<=5242880) IS NOT TRUE THEN RAISE EXCEPTION 'Invalid segment'; END IF;
  INSERT INTO assistant_history_private.segments(action_id,digest,previous,closed_rows)
    VALUES (p_action,updated#>>'{history,digest}',old_snapshot->'history',p_rows);
  UPDATE public.instance_logs SET details=p_details WHERE id=p_action;
  IF NOT FOUND THEN RAISE EXCEPTION 'Segment checkpoint lost'; END IF;
  RETURN true;
END $$;

CREATE FUNCTION public.read_assistant_history_segment(
  p_action uuid,p_instance uuid,p_site uuid,p_user uuid,p_revision uuid,p_digest text
) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT jsonb_build_object('previous',s.previous,'rows',s.closed_rows)
  FROM assistant_history_private.segments s JOIN public.instance_logs a ON a.id=s.action_id
  WHERE (a.id,a.instance_id,a.site_id,a.user_id)=(p_action,p_instance,p_site,p_user)
    AND a.trusted_user_action AND a.log_type='user_action' AND a.details->>'status'='running'
    AND a.details#>>'{assistant_recovery,revision}'=p_revision::text AND s.digest=p_digest
$$;
REVOKE ALL ON FUNCTION public.commit_assistant_history_segment(uuid,uuid,uuid,uuid,uuid,integer,uuid,jsonb,jsonb),
  public.read_assistant_history_segment(uuid,uuid,uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.commit_assistant_history_segment(uuid,uuid,uuid,uuid,uuid,integer,uuid,jsonb,jsonb),
  public.read_assistant_history_segment(uuid,uuid,uuid,uuid,uuid,text) TO service_role;
COMMIT;