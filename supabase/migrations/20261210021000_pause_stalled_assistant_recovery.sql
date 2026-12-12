-- Same-run retries can be awaiting a timer, between turns, or still in
-- progress. Discovery is only a hint; never pause on the cron's clock alone.
BEGIN;
-- Return the fingerprint inputs AND a digest of those same inputs in ONE read
-- snapshot. A transient link inserted/deleted between separate reads must not
-- let the caller attest a graph that doesn't match the digest. Never project
-- transcripts, target outputs, response children, or an out-of-scope reference.
CREATE FUNCTION public.inspect_stalled_assistant_node(p_action uuid, p_instance uuid, p_site uuid, p_user uuid,
  p_revision uuid, p_node uuid, p_generation integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  WITH target AS (
    SELECT n.id,n.parent_node_id,n.type,n.prompt,n.settings FROM public.instance_nodes n JOIN public.instance_logs a
      ON a.id=p_action AND a.instance_id=n.instance_id AND a.site_id=n.site_id AND a.user_id=p_user
    WHERE n.id=p_node AND n.site_id=p_site AND n.instance_id=p_instance AND n.status='running'
      AND (jsonb_typeof(n.settings) IN ('object','null') OR n.settings IS NULL)
      AND a.log_type='user_action' AND a.trusted_user_action AND a.details->>'status'='running'
      AND a.details->>'instance_node_id'=p_node::text AND a.details#>>'{assistant_recovery,revision}'=p_revision::text
      AND a.details->'assistant_recovery' @> jsonb_build_object('version',1,'respawnCount',p_generation,
        'execution',jsonb_build_object('instanceNodeId',p_node))
  ), links AS MATERIALIZED (
    SELECT e.context_node_id,e.site_id,e.type
    FROM public.instance_node_contexts e JOIN target t ON t.id=e.target_node_id LIMIT 65
  ), inputs AS (
    SELECT context_node_id AS id,type FROM links UNION ALL SELECT parent_node_id,'parent_reference' FROM target
    WHERE parent_node_id IS NOT NULL AND NOT EXISTS (SELECT FROM links WHERE context_node_id=parent_node_id)
  ), nodes AS MATERIALIZED (
    SELECT n.id,i.type AS ref_type,n.type,n.prompt,n.result,n.settings FROM inputs i JOIN public.instance_nodes n USING (id)
    WHERE n.instance_id=p_instance AND n.site_id=p_site AND n.status NOT IN ('stopped','cancelled')
      AND (jsonb_typeof(n.settings) IN ('object','null') OR n.settings IS NULL)
  ), bounded AS MATERIALIZED (
    SELECT t.* FROM target t WHERE (SELECT count(*) FROM links)<=64
      AND NOT EXISTS (SELECT FROM links WHERE site_id IS DISTINCT FROM p_site OR type IS NULL)
      AND (SELECT count(*) FROM inputs)=(SELECT count(*) FROM nodes)
      -- Bound raw JSON before aggregation; the recovery fingerprint also has a 2 MiB cap.
      AND coalesce(octet_length(t.type),0)::bigint + coalesce(octet_length(t.prompt::text),0) + coalesce(octet_length(t.settings::text),0) +
        coalesce((SELECT sum(octet_length(ref_type)::bigint + octet_length(type) + coalesce(octet_length(prompt::text),0) +
          coalesce(octet_length(result::text),0) + coalesce(octet_length(settings::text),0)) FROM nodes),0)<=2097152
  ), graph AS MATERIALIZED (
    SELECT jsonb_build_object('target',jsonb_build_object('id',t.id,'type',t.type,'parent',t.parent_node_id,'prompt',t.prompt,
      'settings',CASE WHEN jsonb_typeof(t.settings)='object' THEN t.settings-'ui_position' END), 'linked',coalesce((
        SELECT jsonb_agg(jsonb_build_object('referenceType',ref_type,'id',id,'type',type,'prompt',prompt,'result',result,
          'settings',CASE WHEN jsonb_typeof(settings)='object' THEN settings-'ui_position' END) ORDER BY id,ref_type)
        FROM nodes WHERE t.id IS NOT NULL),'[]')) AS g
    FROM bounded t
  )
  SELECT jsonb_build_object('graph',g,'version',encode(sha256(convert_to(g::text,'UTF8')),'hex'))
  FROM graph WHERE octet_length(g::text)<=2097152;
$$;
REVOKE ALL ON FUNCTION public.inspect_stalled_assistant_node(uuid,uuid,uuid,uuid,uuid,uuid,integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.inspect_stalled_assistant_node(uuid,uuid,uuid,uuid,uuid,uuid,integer) TO service_role;

-- Keep the old five-argument entry point (below); it cannot pause a node.
CREATE FUNCTION public.pause_stalled_assistant_turn(p_action uuid, p_instance uuid,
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
    IF settled THEN reason := 'execution_interrupted';  -- contextual attempt already spent
    ELSIF private_session THEN reason := 'session_required';
    ELSIF (snap->>'respawnCount')::integer >= 5 THEN reason := 'recovery_limit';
    END IF;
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

CREATE OR REPLACE FUNCTION public.pause_stalled_assistant_turn(p_action uuid, p_instance uuid,
  p_site uuid, p_user uuid, p_revision uuid) RETURNS text
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT public.pause_stalled_assistant_turn(p_action,p_instance,p_site,p_user,p_revision,NULL,NULL,NULL,NULL);
$$;
REVOKE ALL ON FUNCTION public.pause_stalled_assistant_turn(uuid,uuid,uuid,uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pause_stalled_assistant_turn(uuid,uuid,uuid,uuid,uuid) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;