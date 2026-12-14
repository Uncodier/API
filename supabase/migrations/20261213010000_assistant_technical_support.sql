BEGIN;

CREATE TABLE public.assistant_technical_support_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  action_id uuid NOT NULL UNIQUE,
  site_id uuid NOT NULL,
  instance_id uuid NOT NULL,
  user_id uuid NOT NULL,
  channel text NOT NULL CHECK (channel IN ('market_fit', 'gear_whatsapp', 'gear_email')),
  action_created_at timestamptz NOT NULL,
  agent_id uuid,
  report jsonb NOT NULL CHECK (jsonb_typeof(report) = 'object' AND octet_length(report::text) <= 32768),
  notification_state text NOT NULL CHECK (notification_state IN ('unconfigured', 'sending', 'accepted', 'unconfirmed')),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.assistant_technical_support_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.assistant_technical_support_requests FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.assistant_technical_support_requests TO service_role;

CREATE FUNCTION public.record_assistant_technical_support(
  p_site uuid, p_instance uuid, p_actor uuid, p_action uuid, p_generation integer,
  p_host text, p_report jsonb, p_notify boolean
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' SET lock_timeout = '3s' AS $$
DECLARE
  a public.instance_logs%ROWTYPE;
  r public.assistant_technical_support_requests%ROWTYPE;
  recovery jsonb;
  execution jsonb;
  channel_name text;
  send_claim boolean;
BEGIN
  IF p_generation IS NULL OR p_generation < 0 OR p_notify IS NULL OR p_host IS NULL OR p_host NOT IN ('market_fit','gear')
    OR public.procurement_workflow_instance_can_read(p_site,p_instance,p_actor) IS NOT TRUE THEN
    RETURN NULL;
  END IF;
  PERFORM 1 FROM public.remote_instances WHERE id = p_instance AND site_id = p_site AND is_archived IS NOT TRUE FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF p_host = 'market_fit' THEN
    -- Use the same monotonic, server-owned Ask admission as plan controls.
    PERFORM 1 FROM connector_result_private.record_turn_heads h
      JOIN connector_result_private.direct_ask_submissions k ON k.action_id = h.action_id
      WHERE h.instance_id = p_instance AND h.action_id = p_action FOR SHARE OF h;
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;

  -- Serialize repeat calls against the exact admitted action, not recent logs
  -- from the shared instance (which may belong to a different Gear turn).
  SELECT * INTO a FROM public.instance_logs WHERE id = p_action AND site_id = p_site
    AND instance_id = p_instance AND user_id = p_actor AND trusted_user_action IS TRUE
    AND log_type = 'user_action' FOR UPDATE;
  IF NOT FOUND OR a.details->>'status' IS DISTINCT FROM 'running' THEN RETURN NULL; END IF;
  recovery := a.details->'assistant_recovery';
  execution := recovery->'execution';
  IF (recovery @> jsonb_build_object('version',1,'respawnCount',p_generation,'inFlight',true,'inFlightKind','turn')) IS NOT TRUE
    OR recovery->>'lease_token' IS NOT NULL OR recovery->>'settledRecovery' = 'evidence_only'
    OR recovery @> '{"conversationOnly":true}' OR recovery->'stepRetry'->>'state' = 'permitted'
    OR execution->>'instanceNodeId' IS NOT NULL OR execution->>'executionMode' IS DISTINCT FROM 'direct' THEN
    RETURN NULL;
  END IF;

  IF p_host = 'market_fit' AND execution->>'agentType' IS NULL
    AND execution @> '{"callerSource":"interactive","catalogUserSession":true}'
    AND a.details->>'prompt_source' = 'assistant_route' AND a.details->>'ask_request_sha256' IS NOT NULL
    AND NOT (a.details ? 'ask_linked_record_ids') AND execution->>'connectorIdHint' IS NULL THEN
    channel_name := 'market_fit';
  ELSIF p_host = 'gear' AND execution->>'agentType' = 'gear'
    AND a.details @> '{"gear_independent_turn":true}' AND EXISTS (
      SELECT 1 FROM public.gear_ingress_receipts WHERE action_id = p_action AND site_id = p_site
        AND instance_id = p_instance AND admitted AND phase IN ('dispatching', 'completed')
    ) THEN
    IF a.details ? 'message_sid' AND NOT (a.details ? 'message_id') THEN channel_name := 'gear_whatsapp';
    ELSIF a.details ? 'message_id' AND NOT (a.details ? 'message_sid') THEN channel_name := 'gear_email';
    END IF;
  END IF;
  IF channel_name IS NULL THEN RETURN NULL; END IF;

  INSERT INTO public.assistant_technical_support_requests
    (action_id, site_id, instance_id, user_id, channel, action_created_at, agent_id, report, notification_state)
  VALUES (p_action,p_site,p_instance,p_actor,channel_name,a.created_at,a.agent_id,p_report,
    CASE WHEN p_notify THEN 'sending' ELSE 'unconfigured' END)
  ON CONFLICT (action_id) DO NOTHING RETURNING * INTO r;
  IF FOUND THEN
    send_claim := p_notify;
  ELSE
    send_claim := false;
    SELECT * INTO STRICT r FROM public.assistant_technical_support_requests
      WHERE action_id = p_action AND site_id = p_site AND instance_id = p_instance AND user_id = p_actor AND channel = channel_name;
    IF r.notification_state = 'unconfigured' AND p_notify THEN
      UPDATE public.assistant_technical_support_requests SET notification_state = 'sending'
        WHERE id = r.id RETURNING * INTO STRICT r;
      send_claim := true;
    END IF;
  END IF;
  RETURN jsonb_build_object('id',r.id,'notification_state',r.notification_state,'send_claim',send_claim,
    'ticket',CASE WHEN send_claim THEN to_jsonb(r) - 'notification_state' ELSE NULL END);
END $$;

REVOKE ALL ON FUNCTION public.record_assistant_technical_support(uuid,uuid,uuid,uuid,integer,text,jsonb,boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_assistant_technical_support(uuid,uuid,uuid,uuid,integer,text,jsonb,boolean) TO service_role;

COMMIT;