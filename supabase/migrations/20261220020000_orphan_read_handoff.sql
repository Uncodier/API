BEGIN;
SET LOCAL lock_timeout='5s';

-- A handoff is not a new enrollment. Keep the original ownership fence, and
-- consume one exact read revision only after the next workflow takes Redis.
ALTER TABLE assistant_plan_private.orphans
  ADD COLUMN retry_at timestamptz, ADD COLUMN watchdog_at timestamptz, ADD COLUMN retry_revision timestamptz,
  ADD COLUMN retry_step text, ADD COLUMN retry_turn bigint, ADD COLUMN retry_attempt int DEFAULT 0 NOT NULL;
CREATE INDEX orphan_retry_due ON assistant_plan_private.orphans(coalesce(retry_at,watchdog_at),plan_id);

-- The start-of-turn CAS also says 'exhausted', but consumes this witness
-- BEFORE inference. Only a new, acknowledged post-turn history arms it.
CREATE FUNCTION assistant_plan_private.watch_settled_turn() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE q assistant_plan_private.orphans; cp jsonb; prior jsonb; target text;
BEGIN
  SELECT * INTO q FROM assistant_plan_private.orphans WHERE plan_id=NEW.id AND claim_id IS NOT NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF q.retry_at IS NOT NULL THEN RAISE serialization_failure USING MESSAGE='Read handoff already scheduled'; END IF;
  IF q.watchdog_at IS NOT NULL THEN
    UPDATE assistant_plan_private.orphans SET watchdog_at=NULL WHERE plan_id=NEW.id;
  END IF;
  IF (SELECT count(*) FROM jsonb_array_elements(NEW.steps) x WHERE x->>'status'='in_progress')<>1 THEN RETURN NULL; END IF;
  SELECT x->>'id',x#>'{result,assistant_execution}',y#>'{result,assistant_execution}' INTO target,cp,prior
    FROM jsonb_array_elements(NEW.steps) x JOIN jsonb_array_elements(OLD.steps) y ON x->>'id'=y->>'id'
    WHERE x->>'status'='in_progress' AND y->>'status'='in_progress' AND x->>'completed_at' IS NULL;
  IF (cp @> jsonb_build_object('version',1,'resultContractVersion',2,'state','exhausted','orphan_plan_claim_id',q.claim_id)
    AND cp-ARRAY['version','resultContractVersion','state','orphan_plan_claim_id','turns','messages']='{}'
    AND jsonb_typeof(cp->'messages')='array' AND cp->'messages'<>'[]' AND cp->'messages'<>prior->'messages'
    AND jsonb_typeof(cp->'turns')='number' AND cp->>'turns' ~ '^[0-9]{1,15}$'
    AND prior->>'turns' ~ '^[0-9]{1,15}$' AND (cp->>'turns')::numeric=(prior->>'turns')::numeric+1) IS TRUE THEN
    UPDATE assistant_plan_private.orphans SET watchdog_at=clock_timestamp()+interval '20 minutes',
      retry_revision=NEW.updated_at,retry_step=target,retry_turn=(cp->>'turns')::bigint,retry_attempt=0 WHERE plan_id=NEW.id;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION assistant_plan_private.watch_settled_turn() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER watch_settled_turn AFTER UPDATE ON public.instance_plans FOR EACH ROW
  WHEN (NEW.status='in_progress' AND OLD.status='in_progress') EXECUTE FUNCTION assistant_plan_private.watch_settled_turn();

CREATE FUNCTION public.defer_orphan_read(p_plan_id uuid,p_claim_id uuid,p_step text,p_delay_ms integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='250ms' AS $$
DECLARE q assistant_plan_private.orphans; p public.instance_plans; cp jsonb; attempt int;
BEGIN
  SELECT * INTO q FROM assistant_plan_private.orphans WHERE plan_id=p_plan_id AND claim_id=p_claim_id AND retry_at IS NULL;
  IF NOT FOUND OR p_delay_ms IS NULL OR p_delay_ms NOT BETWEEN 0 AND 86400000 OR
    assistant_plan_private.orphan_allowed(q,'active') IS NOT TRUE THEN RETURN false; END IF;
  SELECT * INTO p FROM public.instance_plans WHERE id=q.plan_id;
  IF p.updated_at IS NULL OR p.completion_reason IS NOT NULL OR
    (SELECT count(*) FROM jsonb_array_elements(p.steps) x WHERE x->>'status'='in_progress')<>1 THEN RETURN false; END IF;
  SELECT x#>'{result,assistant_execution}' INTO cp FROM jsonb_array_elements(p.steps) x
    WHERE x->>'id'=p_step AND x->>'status'='in_progress' AND x->>'completed_at' IS NULL;
  -- Allowlist the reader wire shape. Unknown flags (including billing, input,
  -- cancellation and effect gates) never grant authority to run another turn.
  IF (cp @> jsonb_build_object('version',1,'resultContractVersion',2,'state','exhausted','orphan_plan_claim_id',q.claim_id)
    AND cp-ARRAY['version','resultContractVersion','state','orphan_plan_claim_id','turns','messages']='{}'
    AND jsonb_typeof(cp->'messages')='array' AND cp->'messages'<>'[]'
    AND jsonb_typeof(cp->'turns')='number' AND cp->>'turns' ~ '^[0-9]{1,15}$') IS NOT TRUE THEN RETURN false; END IF;
  attempt:=CASE WHEN q.retry_step=p_step AND q.retry_turn=(cp->>'turns')::bigint THEN q.retry_attempt+1 ELSE 1 END;
  IF attempt>3 THEN RETURN false; END IF;
  UPDATE assistant_plan_private.orphans SET retry_revision=p.updated_at,retry_step=p_step,
    retry_turn=(cp->>'turns')::bigint,retry_attempt=attempt,
    retry_at=clock_timestamp()+greatest(p_delay_ms,60000*attempt*attempt)*interval '1 millisecond'
    WHERE plan_id=p_plan_id AND claim_id=p_claim_id AND retry_at IS NULL;
  RETURN FOUND;
END $$;

ALTER FUNCTION public.list_ready_orphan_plans() SET SCHEMA assistant_plan_private;
ALTER FUNCTION public.claim_ready_orphan_plan(uuid) SET SCHEMA assistant_plan_private;
REVOKE ALL ON FUNCTION assistant_plan_private.list_ready_orphan_plans(),assistant_plan_private.claim_ready_orphan_plan(uuid) FROM service_role;

CREATE FUNCTION public.list_ready_orphan_plans() RETURNS SETOF uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='250ms' AS $$
DECLARE q assistant_plan_private.orphans; emitted int:=0;
BEGIN
  FOR q IN SELECT o.* FROM assistant_plan_private.orphans o JOIN public.instance_plans p ON p.id=o.plan_id
    WHERE coalesce(o.retry_at,o.watchdog_at)<=now() AND p.updated_at=o.retry_revision AND p.status='in_progress'
    ORDER BY coalesce(o.retry_at,o.watchdog_at),o.plan_id LIMIT 64 LOOP
    IF assistant_plan_private.orphan_allowed(q,'active') THEN
      RETURN NEXT q.plan_id; emitted:=emitted+1; EXIT WHEN emitted=2;
    END IF;
  END LOOP;
  RETURN QUERY SELECT * FROM assistant_plan_private.list_ready_orphan_plans() LIMIT (5-emitted);
END $$;

CREATE FUNCTION public.claim_ready_orphan_plan(p_plan_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='250ms' AS $$
DECLARE q assistant_plan_private.orphans;
BEGIN
  SELECT * INTO q FROM assistant_plan_private.orphans WHERE plan_id=p_plan_id AND coalesce(retry_at,watchdog_at)<=now();
  IF NOT FOUND THEN RETURN assistant_plan_private.claim_ready_orphan_plan(p_plan_id); END IF;
  IF assistant_plan_private.orphan_allowed(q,'active') IS NOT TRUE THEN RETURN NULL; END IF;
  UPDATE assistant_plan_private.orphans o SET retry_at=NULL,watchdog_at=NULL FROM public.instance_plans p
    WHERE o.plan_id=q.plan_id AND o.claim_id=q.claim_id AND coalesce(o.retry_at,o.watchdog_at)=coalesce(q.retry_at,q.watchdog_at) AND o.retry_revision=q.retry_revision
      AND p.id=o.plan_id AND p.updated_at=o.retry_revision AND p.status='in_progress';
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('plan_id',q.plan_id,'site_id',q.site_id,'instance_id',q.instance_id,'user_id',q.user_id,
    'claim_id',q.claim_id,'resume_step',q.retry_step);
END $$;

CREATE OR REPLACE FUNCTION public.orphan_plan_claim_active(p_plan_id uuid,p_claim_id uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path='' SET lock_timeout='250ms' AS $$
  SELECT EXISTS (SELECT FROM assistant_plan_private.orphans q WHERE q.plan_id=p_plan_id AND q.claim_id=p_claim_id
    AND q.retry_at IS NULL AND assistant_plan_private.orphan_allowed(q,'active'));
$$;
REVOKE ALL ON FUNCTION public.list_ready_orphan_plans(),public.claim_ready_orphan_plan(uuid),public.defer_orphan_read(uuid,uuid,text,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.list_ready_orphan_plans(),public.claim_ready_orphan_plan(uuid),public.defer_orphan_read(uuid,uuid,text,integer) TO service_role;

-- Diagnostic only. Never use a public reason string to authorize a retry.
CREATE FUNCTION assistant_plan_private.explain_pause() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM assistant_plan_private.bindings WHERE plan_id=OLD.id) AND
     NOT EXISTS (SELECT FROM assistant_plan_private.orphans WHERE plan_id=OLD.id) THEN RETURN NEW; END IF;
  IF OLD.status='paused' AND NEW.status='in_progress' AND NEW.completion_reason=OLD.completion_reason AND
     OLD.completion_reason IN ('manual_pause','needs_input','context_overflow','reconciliation_required','pause_unclassified') THEN
    NEW.completion_reason:=NULL;
  ELSIF NEW.status='paused' AND OLD.status<>'paused' AND nullif(btrim(NEW.completion_reason),'') IS NULL THEN
    NEW.completion_reason:=CASE
      WHEN EXISTS (SELECT FROM assistant_plan_private.bindings b JOIN assistant_plan_private.receipts r USING(action_id,plan_id)
        WHERE b.plan_id=OLD.id AND r.command='pause' AND r.outcome='paused') THEN 'manual_pause'
      WHEN NEW.steps @> '[{"status":"in_progress","result":{"assistant_execution":{"awaitingInput":true}}}]' THEN 'needs_input'
      WHEN NEW.steps @> '[{"status":"in_progress","error_message":"Required plan context exceeds the model input budget. No turn was dispatched."}]' THEN 'context_overflow'
      WHEN NEW.steps @> '[{"status":"in_progress","result":{"assistant_execution":{"state":"running"}}}]' THEN 'reconciliation_required'
      ELSE 'pause_unclassified' END;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION assistant_plan_private.explain_pause() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER zy_plan_pause_reason BEFORE UPDATE OF status ON public.instance_plans FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status AND (OLD.status='paused' OR NEW.status='paused'))
  EXECUTE FUNCTION assistant_plan_private.explain_pause();
COMMIT;