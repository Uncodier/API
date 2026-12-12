-- Stop only the current owner of an interrupted turn. The status and visible
-- notice commit together. The checkpoint (including uncertain effects) stays
-- intact; this is not a failure of the instance, a plan, or an external tool.
BEGIN;
CREATE FUNCTION public.pause_interrupted_assistant_turn(p_action uuid, p_instance uuid,
  p_site uuid, p_user uuid, p_revision uuid, p_generation integer, p_reason text, p_message text)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE act public.instance_logs%ROWTYPE;
BEGIN
  IF p_reason IS NULL OR p_reason NOT IN ('recovery_exhausted','execution_interrupted','provider_unavailable','context_unavailable')
     OR p_message IS NULL OR length(p_message) NOT BETWEEN 1 AND 256 THEN RETURN 'unconfirmed'; END IF;

  -- Trusted user action admission takes FOR SHARE on this same instance.
  -- Serialize that admission with the newest-action check without mutating it.
  PERFORM FROM public.remote_instances WHERE id=p_instance AND site_id=p_site
    AND is_archived IS NOT TRUE FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN 'superseded'; END IF;
  SELECT * INTO act FROM public.instance_logs WHERE id=p_action AND instance_id=p_instance
    AND site_id=p_site AND user_id=p_user AND log_type='user_action' AND trusted_user_action
    AND details->'assistant_recovery' @> jsonb_build_object('version',1,'respawnCount',p_generation)
    AND details#>>'{assistant_recovery,revision}'=p_revision::text
    AND NOT ((details->'assistant_recovery') ? 'lease_token') FOR UPDATE;
  IF NOT FOUND THEN RETURN 'superseded'; END IF;
  -- Match isIndependentGearAction: neither a lone metadata flag nor a shared
  -- Gear agent is an independent turn. Exact scope/owner checks still apply.
  IF NOT (act.details @> '{"gear_independent_turn":true,"assistant_recovery":{"execution":{"agentType":"gear","executionMode":"direct"}}}')
    AND EXISTS (SELECT FROM public.instance_logs WHERE instance_id=p_instance AND site_id=p_site
      AND trusted_user_action AND log_type='user_action' AND (created_at,id)>(act.created_at,act.id))
    THEN RETURN 'superseded'; END IF;

  -- Idempotent redelivery, including a lost RPC reply. Never replace a pause
  -- installed by a different owner/policy, cancellation, or successful finish.
  IF act.details @> jsonb_build_object('status','paused','recovery_pause_code','ASSISTANT_INTERRUPTED_PAUSED',
      'recovery_pause_reason',p_reason) THEN RETURN 'paused'; END IF;
  IF act.details->>'status' IS DISTINCT FROM 'running' THEN RETURN 'superseded'; END IF;
  UPDATE public.instance_logs SET details=details || jsonb_build_object('status','paused',
    'recovery_pause_reason',p_reason,'recovery_pause_code','ASSISTANT_INTERRUPTED_PAUSED') WHERE id=p_action;
  INSERT INTO public.instance_logs(log_type,level,message,site_id,instance_id,user_id,parent_log_id,details)
    VALUES('agent_action','info',p_message,p_site,p_instance,p_user,p_action,
      jsonb_strip_nulls(jsonb_build_object('response_type','assistant_response','source','assistant_recovery_pause',
        'code','ASSISTANT_INTERRUPTED_PAUSED','recovery_pause_reason',p_reason,'user_log_id',p_action,
        'request_id',act.details->>'request_id')));
  RETURN 'paused';
END $$;
REVOKE ALL ON FUNCTION public.pause_interrupted_assistant_turn(uuid,uuid,uuid,uuid,uuid,integer,text,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pause_interrupted_assistant_turn(uuid,uuid,uuid,uuid,uuid,integer,text,text) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;