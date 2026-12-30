-- Extend the existing watchdog without changing its private, node, latest-action,
-- inactivity or authorization guards. Never respawn an unsettled Ask inference.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE OR REPLACE FUNCTION public.pause_stalled_assistant_turn(p_action uuid, p_instance uuid,
  p_site uuid, p_user uuid, p_revision uuid, p_node uuid, p_generation integer,
  p_fingerprint text, p_graph_version text) RETURNS text
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  act public.instance_logs%ROWTYPE; snap jsonb; execution jsonb; reason text;
  settled boolean; private_session boolean; independent boolean; started timestamptz;
  cutoff timestamptz := statement_timestamp() - interval '15 minutes';
BEGIN
  -- Trusted user action admission takes FOR SHARE on this same instance. Do
  -- not pause a superseded action while a newer request is being inserted.
  PERFORM FROM public.remote_instances WHERE id=p_instance AND site_id=p_site
    AND is_archived IS NOT TRUE FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN 'skipped_changed_checkpoint'; END IF;
  SELECT * INTO act FROM public.instance_logs WHERE id=p_action AND instance_id=p_instance
    AND site_id=p_site AND user_id=p_user AND log_type='user_action' AND trusted_user_action
    AND details->>'status'='running' AND details#>>'{assistant_recovery,revision}'=p_revision::text FOR UPDATE;
  IF NOT FOUND THEN RETURN 'skipped_changed_checkpoint'; END IF;
  snap := act.details->'assistant_recovery'; execution := snap->'execution';
  settled := coalesce(snap->>'settledRecovery' IN ('context','evidence_only'),false);
  private_session := execution @> '{"callerSource":"interactive"}' AND
    (execution @> '{"catalogUserSession":true}' OR execution->>'connectorIdHint' IS NOT NULL);
  independent := act.details @> '{"gear_independent_turn":true,"assistant_recovery":{"execution":{"agentType":"gear","executionMode":"direct"}}}';

  IF NOT (snap @> '{"version":1}') OR snap ? 'lease_token'
    OR (coalesce(execution ? 'instanceNodeId',false) IS DISTINCT FROM (p_node IS NOT NULL))
    OR (p_node IS NULL AND (snap ? 'nodeFingerprint' OR act.details->>'instance_node_id' IS NOT NULL))
    OR snap->>'lastActivityAt' IS NULL
    -- Never use a Gear marker alone, or change the existing Gear stale policy
    -- for ordinary checkpoints. Only the new stranded retry states pause.
    OR (act.details @> '{"gear_independent_turn":true}' AND NOT (independent AND settled))
    OR (NOT independent AND EXISTS (SELECT FROM public.instance_logs WHERE instance_id=p_instance AND site_id=p_site
      AND trusted_user_action AND log_type='user_action' AND (created_at,id)>(act.created_at,act.id)))
    OR (NOT independent AND EXISTS (SELECT FROM public.instance_plans WHERE instance_id=p_instance AND site_id=p_site
      AND status IN ('pending','in_progress','active','paused') AND
      (metadata @> '{"workflow_run":true}' OR metadata @> '{"workflow_template":true}' OR metadata ? 'requirement_id')))
    THEN RETURN 'skipped_changed_checkpoint'; END IF;

  IF p_node IS NOT NULL THEN
    IF p_generation IS NULL OR p_generation < 0 OR p_fingerprint IS NULL OR p_fingerprint !~ '^[0-9a-f]{64}$'
      OR p_graph_version IS NULL OR p_graph_version !~ '^[0-9a-f]{64}$'
      OR NOT (snap @> jsonb_build_object('execution',jsonb_build_object('instanceNodeId',p_node),
        'nodeFingerprint',p_fingerprint,'respawnCount',p_generation))
      OR act.details->>'instance_node_id' IS DISTINCT FROM p_node::text OR act.details @> '{"gear_independent_turn":true}'
      OR (snap ? 'settledRecovery' AND NOT (snap @> '{"settledRecovery":"evidence_only"}'))
      THEN RETURN 'skipped_changed_checkpoint'; END IF;
    IF snap @> '{"inFlight":true,"inFlightKind":"turn"}' AND NOT (snap ? 'settledTurnPending') AND snap->>'inFlightSince' IS NOT NULL THEN
      started := (snap->>'inFlightSince')::timestamptz;
    ELSIF snap @> '{"inFlight":false,"settledRecovery":"evidence_only"}' AND NOT (snap ? 'inFlightKind') THEN
      started := act.created_at;
    ELSE RETURN 'skipped_changed_checkpoint'; END IF;
    reason := 'execution_interrupted';
  ELSIF snap @> '{"inFlight":true,"inFlightKind":"turn"}' AND snap->>'inFlightSince' IS NOT NULL THEN
    started := (snap->>'inFlightSince')::timestamptz;
    IF execution->>'askReview' IN ('v1','v2') AND execution->>'executionMode'='direct' AND
      (snap#>>'{review,status}'='running' OR snap#>>'{objective,status}'='running' OR
       snap#>>'{messages,-1,name}'='ask_review_pending_v1' OR snap ? 'askDelivery') THEN
      reason := 'execution_interrupted';
    ELSIF settled THEN reason := 'execution_interrupted';  -- contextual attempt already spent
    ELSIF private_session THEN reason := 'session_required';
    ELSIF (snap->>'respawnCount')::integer >= 5 THEN reason := 'recovery_limit';
    END IF;
  ELSIF snap @> '{"inFlight":false}' AND NOT (snap ? 'inFlightKind') AND snap ? 'askDelivery'
    AND execution->>'askReview' IN ('v1','v2') AND execution->>'executionMode'='direct' THEN
    reason := 'execution_interrupted';
    started := act.created_at;
  ELSIF snap @> '{"inFlight":false}' AND NOT (snap ? 'inFlightKind') AND settled AND
    (snap @> '{"settledTurnPending":true}' OR private_session OR snap->>'settledRecovery'='evidence_only') THEN
    reason := 'execution_interrupted';
    -- READY/after-checkpoint snapshots have no inFlightSince. Include a late
    -- heartbeat written on an older log belonging to this same action window.
    started := act.created_at;
  END IF;
  IF reason IS NULL OR greatest(act.created_at, started, (snap->>'lastActivityAt')::timestamptz,
    (snap->>'retryNotBefore')::timestamptz)>cutoff THEN RETURN 'skipped_changed_checkpoint'; END IF;
  IF p_node IS NOT NULL THEN
    -- FOR UPDATE conflicts with the FK key-share checks for new direct links
    -- and response children. Only lock this node's graph; a busy writer wins.
    PERFORM FROM public.instance_nodes WHERE id=p_node AND instance_id=p_instance AND site_id=p_site
      AND status='running' AND greatest(created_at,updated_at)<=cutoff FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'skipped_changed_checkpoint'; END IF;
    IF (SELECT count(*) FROM (SELECT FROM public.instance_node_contexts WHERE target_node_id=p_node LIMIT 65) e)>64
      OR (SELECT count(*) FROM (SELECT FROM public.instance_nodes WHERE parent_node_id=p_node LIMIT 129) c)>128
      THEN RETURN 'skipped_changed_checkpoint'; END IF;
    PERFORM FROM public.instance_node_contexts WHERE target_node_id=p_node ORDER BY id FOR SHARE NOWAIT;
    PERFORM FROM public.instance_nodes WHERE instance_id=p_instance AND site_id=p_site AND (id IN (
      SELECT context_node_id FROM public.instance_node_contexts WHERE target_node_id=p_node UNION ALL
      SELECT parent_node_id FROM public.instance_nodes WHERE id=p_node)
      OR parent_node_id=p_node) ORDER BY id FOR SHARE NOWAIT;
    IF (public.inspect_stalled_assistant_node(p_action,p_instance,p_site,p_user,p_revision,p_node,p_generation)->>'version') IS DISTINCT FROM p_graph_version
      OR EXISTS (SELECT FROM public.instance_nodes WHERE parent_node_id=p_node AND type='response'
        AND (instance_id IS DISTINCT FROM p_instance OR site_id IS DISTINCT FROM p_site OR
          greatest(created_at,updated_at)>cutoff OR status IN ('pending','stopped','cancelled')))
      THEN RETURN 'skipped_changed_checkpoint'; END IF;
    -- A response bound by a previous chunk may since have moved or vanished.
    -- The initial crash legitimately has no response identity yet.
    IF snap ? 'continuation' AND (jsonb_typeof(snap#>'{continuation,responseNodeIds}') IS DISTINCT FROM 'array' OR
      EXISTS (SELECT FROM jsonb_array_elements_text(snap#>'{continuation,responseNodeIds}') r(id)
        WHERE NOT EXISTS (SELECT FROM public.instance_nodes n WHERE n.parent_node_id=p_node AND n.site_id=p_site
          AND n.instance_id=p_instance AND n.type='response' AND n.id::text=r.id)))
      THEN RETURN 'skipped_changed_checkpoint'; END IF;
    -- Node streaming can heartbeat an older log from before the current turn.
    started := act.created_at;
  END IF;
  IF independent OR p_node IS NOT NULL THEN
    -- Check action-local observations, even if an older log has fallen out of
    -- the scan tail. Only independent Gear skips the shared log check below.
    IF EXISTS (SELECT FROM jsonb_array_elements(snap->'toolObservations') obs
      WHERE obs->>'observedAt' IS NULL OR (obs->>'observedAt')::timestamptz > cutoff)
      THEN RETURN 'skipped_changed_checkpoint'; END IF;
  END IF;
  IF NOT independent AND EXISTS (SELECT FROM public.instance_logs WHERE instance_id=p_instance AND site_id=p_site
    AND created_at >= started AND log_type IN ('user_action','agent_action','thinking','tool_call','infrastructure')
    AND greatest(created_at,(details->>'last_activity_at')::timestamptz)>cutoff)
    THEN RETURN 'skipped_changed_checkpoint'; END IF;

  UPDATE public.instance_logs SET details=details || jsonb_build_object('status','paused','recovery_pause_reason',reason)
    WHERE id=p_action;
  INSERT INTO public.instance_logs(log_type,level,message,site_id,instance_id,user_id,parent_log_id,details)
    VALUES('agent_action','info',CASE reason WHEN 'session_required' THEN
      'This turn paused after an interruption. Its private session could not be resumed; completion was not confirmed.'
      WHEN 'recovery_limit' THEN
      'This turn paused after reaching its recovery limit. Completion of the request was not confirmed.'
      ELSE 'This turn paused after an interruption. The assistant could not confirm whether the last operation finished.' END,
      p_site,p_instance,p_user,p_action,jsonb_strip_nulls(jsonb_build_object('response_type','assistant_response','user_log_id',p_action,
      'source','assistant_recovery_pause','recovery_pause_reason',reason,'request_id',act.details->>'request_id')));
  RETURN 'paused_' || reason;
EXCEPTION WHEN lock_not_available THEN RETURN 'skipped_changed_checkpoint';
END $$;
REVOKE ALL ON FUNCTION public.pause_stalled_assistant_turn(uuid,uuid,uuid,uuid,uuid,uuid,integer,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pause_stalled_assistant_turn(uuid,uuid,uuid,uuid,uuid,uuid,integer,text,text) TO service_role;
COMMIT;
