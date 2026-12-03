-- Pause only the exact stalled revision observed by assistant-respawn. The
-- notice and release of the pending-work gate must commit together.
BEGIN;
CREATE FUNCTION public.pause_stalled_assistant_turn(p_action uuid, p_instance uuid,
  p_site uuid, p_user uuid, p_revision uuid) RETURNS text
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE act public.instance_logs%ROWTYPE; snap jsonb; execution jsonb; reason text;
  cutoff timestamptz := statement_timestamp() - interval '15 minutes';
BEGIN
  SELECT * INTO act FROM public.instance_logs WHERE id=p_action AND instance_id=p_instance
    AND site_id=p_site AND user_id=p_user AND log_type='user_action' AND trusted_user_action
    AND details->>'status'='running' AND details#>>'{assistant_recovery,revision}'=p_revision::text FOR UPDATE;
  IF NOT FOUND THEN RETURN 'skipped_changed_checkpoint'; END IF;
  snap := act.details->'assistant_recovery'; execution := snap->'execution';
  IF NOT (snap @> '{"version":1,"inFlight":true,"inFlightKind":"turn"}')
    OR snap ? 'lease_token' OR execution ? 'instanceNodeId' OR act.details @> '{"gear_independent_turn":true}'
    OR snap->>'lastActivityAt' IS NULL OR snap->>'inFlightSince' IS NULL
    OR greatest((snap->>'lastActivityAt')::timestamptz,(snap->>'inFlightSince')::timestamptz,act.created_at)>cutoff
    OR EXISTS (SELECT FROM public.instance_logs WHERE instance_id=p_instance AND site_id=p_site
      AND trusted_user_action AND log_type='user_action' AND (created_at,id)>(act.created_at,act.id))
    OR EXISTS (SELECT FROM public.instance_plans WHERE instance_id=p_instance AND site_id=p_site
      AND status IN ('pending','in_progress','active','paused') AND
      (metadata @> '{"workflow_run":true}' OR metadata @> '{"workflow_template":true}' OR metadata ? 'requirement_id'))
    THEN RETURN 'skipped_changed_checkpoint'; END IF;
  IF execution @> '{"callerSource":"interactive"}' AND
    (execution @> '{"catalogUserSession":true}' OR execution->>'connectorIdHint' IS NOT NULL) THEN
    reason := 'session_required';
  ELSIF (snap->>'respawnCount')::integer >= 5 THEN reason := 'recovery_limit';
  ELSE RETURN 'skipped_changed_checkpoint'; END IF;
  -- Streaming updates can advance the heartbeat on an existing log without
  -- changing the checkpoint revision. Do not interrupt a progressing turn.
  IF EXISTS (SELECT FROM public.instance_logs WHERE instance_id=p_instance AND site_id=p_site
    AND created_at >= (snap->>'inFlightSince')::timestamptz
    AND log_type IN ('user_action','agent_action','thinking','tool_call','infrastructure')
    AND greatest(created_at,(details->>'last_activity_at')::timestamptz)>cutoff)
    THEN RETURN 'skipped_changed_checkpoint'; END IF;
  UPDATE public.instance_logs SET details=details || jsonb_build_object('status','paused','recovery_pause_reason',reason)
    WHERE id=p_action;
  INSERT INTO public.instance_logs(log_type,level,message,site_id,instance_id,user_id,parent_log_id,details)
    VALUES('agent_action','info',CASE WHEN reason='session_required' THEN
      'This turn was interrupted and needs your session to continue. Check the last result before sending a new request.'
      ELSE 'This turn was interrupted and reached its recovery limit. Check the last result before sending a new request.' END,
      p_site,p_instance,p_user,p_action,jsonb_build_object('response_type','assistant_response','user_log_id',p_action,
      'source','assistant_recovery_pause','recovery_pause_reason',reason));
  RETURN 'paused_' || reason;
END $$;
REVOKE ALL ON FUNCTION public.pause_stalled_assistant_turn(uuid,uuid,uuid,uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pause_stalled_assistant_turn(uuid,uuid,uuid,uuid,uuid) TO service_role;
COMMIT;