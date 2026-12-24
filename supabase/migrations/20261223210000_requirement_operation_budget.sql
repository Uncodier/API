BEGIN;
SET LOCAL lock_timeout = '5s';

-- Never call evaluate_requirement_cycle_budget inside an active tool/model:
-- that RPC can finish the claim before the worker journals its outcome.
-- The owning assertion locks requirement -> mapping -> session. Keep the same
-- lock through admission AND the existing ledger operation, across all payers.
CREATE FUNCTION public.requirement_operation_admission(
  p_requirement_id uuid, p_run_id text, p_generation integer, p_session_id uuid,
  p_site_id uuid, p_amount numeric
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE observation jsonb; cap numeric; spent numeric;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 OR p_amount::text IN ('NaN','Infinity','-Infinity') OR
    public.assert_agent_requirement_run(p_requirement_id,p_run_id,p_generation,p_session_id) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Invalid operation admission' USING ERRCODE='42501';
  END IF;
  SELECT budget INTO STRICT cap FROM public.requirements WHERE id=p_requirement_id AND site_id=p_site_id FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM public.harness_sessions WHERE id=p_session_id AND site_id=p_site_id
      AND snapshot#>>'{request,requirementId}'=p_requirement_id::text AND snapshot->>'status'='running'
      AND lease_owner IS NOT NULL AND lease_expires_at>clock_timestamp()) THEN
    RAISE EXCEPTION 'Inactive session' USING ERRCODE='42501';
  END IF;
  -- Pending external spend is not a shortage and does not authorize another operation.
  IF EXISTS (SELECT 1 FROM public.harness_model_credit_reservations WHERE requirement_id=p_requirement_id
      AND state IN ('reserved','dispatched','pending')) THEN
    RETURN jsonb_build_object('success',false,'state','billing_unconfirmed');
  END IF;
  IF cap IS NULL THEN RETURN jsonb_build_object('success',true); END IF;
  observation := public.requirement_budget_observation(p_requirement_id);
  spent := (observation->>'spent_usd')::numeric;
  IF spent IS NULL OR spent < 0 OR (observation->>'budget_usd')::numeric IS DISTINCT FROM cap OR
      (observation->>'pending_model_reservations')::integer IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'Unconfirmed requirement spend';
  END IF;
  IF spent + p_amount > cap THEN
    RETURN jsonb_build_object('success',false,'state','requirement_budget_insufficient',
      'spent_usd',spent,'budget_usd',cap,'required',p_amount);
  END IF;
  RETURN jsonb_build_object('success',true);
END;
$$;

-- Preserve the original event idempotency contract, including a lost reserve reply.
CREATE FUNCTION public.reserve_requirement_inference_v2(
  p_requirement_id uuid,p_run_id text,p_generation integer,p_session_id uuid,p_event_id uuid,p_amount numeric
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE site uuid; admission jsonb; prior text;
BEGIN
  IF public.assert_agent_requirement_run(p_requirement_id,p_run_id,p_generation,p_session_id) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Invalid requirement owner' USING ERRCODE='42501';
  END IF;
  SELECT site_id INTO STRICT site FROM public.requirements WHERE id=p_requirement_id FOR UPDATE;
  SELECT state INTO prior FROM public.harness_model_credit_reservations WHERE session_id=p_session_id
    AND event_id=p_event_id AND site_id=site AND requirement_id=p_requirement_id AND amount=p_amount;
  IF FOUND THEN RETURN jsonb_build_object('success',true,'state',prior); END IF;
  admission := public.requirement_operation_admission(p_requirement_id,p_run_id,p_generation,p_session_id,site,p_amount);
  IF admission->>'success' IS DISTINCT FROM 'true' THEN RETURN admission; END IF;
  RETURN public.reserve_agent_requirement_credits(p_requirement_id,p_run_id,p_generation,p_session_id,p_event_id,p_amount);
END;
$$;

-- This is a single non-retryable debit, not a lookup or a second deduction.
CREATE FUNCTION public.deduct_requirement_tool_credits(
  p_requirement_id uuid,p_run_id text,p_generation integer,p_session_id uuid,p_site_id uuid,
  p_amount numeric,p_type text,p_description text,p_metadata jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE admission jsonb;
BEGIN
  IF p_type IS NULL OR p_type LIKE 'agent_model_%' OR p_type='sandbox_usage' OR jsonb_typeof(p_metadata) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid tool debit';
  END IF;
  admission := public.requirement_operation_admission(p_requirement_id,p_run_id,p_generation,p_session_id,p_site_id,p_amount);
  IF admission->>'success' IS DISTINCT FROM 'true' THEN RETURN admission; END IF;
  RETURN public.deduct_credits(p_site_id,p_amount,p_type,p_description,p_metadata || jsonb_build_object(
    'requirement_id',p_requirement_id,'session_id',p_session_id,'execution_generation',p_generation,'run_id',p_run_id));
END;
$$;

REVOKE ALL ON FUNCTION public.requirement_operation_admission(uuid,text,integer,uuid,uuid,numeric),
  public.reserve_requirement_inference_v2(uuid,text,integer,uuid,uuid,numeric),
  public.deduct_requirement_tool_credits(uuid,text,integer,uuid,uuid,numeric,text,text,jsonb)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.reserve_requirement_inference_v2(uuid,text,integer,uuid,uuid,numeric),
  public.deduct_requirement_tool_credits(uuid,text,integer,uuid,uuid,numeric,text,text,jsonb) TO service_role;
COMMIT;
