BEGIN;
SET LOCAL lock_timeout='5s';

-- Only the stop RPC records this marker. A public reason string or editable
-- plan metadata alone must not qualify an unrelated plan for cleanup.
ALTER TABLE assistant_plan_private.bindings ADD COLUMN orphan_pause_reason text
  CHECK (orphan_pause_reason IN ('interrupted','insufficient_credits','reconciliation_required'));

-- Stop only. A lost authorization/head/lease disallows execution, but must not
-- strand the exact claimed plan. No step, result or completion time is reset.
CREATE FUNCTION public.pause_orphan_plan(p_plan_id uuid,p_claim_id uuid,p_reason text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='2s' AS $$
DECLARE q assistant_plan_private.orphans;
BEGIN
  IF p_claim_id IS NULL OR p_reason IS NULL OR p_reason NOT IN
    ('interrupted','insufficient_credits','reconciliation_required') THEN RETURN false; END IF;
  -- Controls and execution writes serialize on the plan. Check the private
  -- token again after the lock; never replace a subsequent manual binding.
  PERFORM FROM public.instance_plans p JOIN assistant_plan_private.orphans o ON o.plan_id=p.id
    WHERE p.id=p_plan_id AND p.status='in_progress' AND o.claim_id=p_claim_id FOR UPDATE OF p;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO q FROM assistant_plan_private.orphans WHERE plan_id=p_plan_id AND claim_id=p_claim_id FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO assistant_plan_private.bindings(plan_id,action_id,status,orphan_pause_reason) VALUES(q.plan_id,q.action_id,'paused',p_reason)
    ON CONFLICT (plan_id) DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;
  -- The ordinary guards retain the paused binding and retire the orphan row.
  -- A fresh manual start must still pass normal authorization/checkpoint rules.
  UPDATE public.instance_plans SET status='paused',completion_reason=p_reason,updated_at=clock_timestamp() WHERE id=q.plan_id;
  IF NOT FOUND OR NOT EXISTS (SELECT FROM public.instance_plans WHERE id=q.plan_id AND status='paused' AND completion_reason=p_reason)
    OR EXISTS (SELECT FROM assistant_plan_private.orphans WHERE plan_id=q.plan_id) THEN
    RAISE check_violation USING MESSAGE='Orphan stop was not acknowledged'; END IF;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.pause_orphan_plan(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.pause_orphan_plan(uuid,uuid,text) TO service_role;

-- The explicit start RPC has already upserted its protected receipt and
-- binding under the plan lock. Consume only a pause written by the orphan RPC.
CREATE FUNCTION assistant_plan_private.clear_resumed_orphan_reason() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE prior_reason text;
BEGIN
  SELECT b.orphan_pause_reason INTO prior_reason FROM assistant_plan_private.bindings b
    JOIN assistant_plan_private.receipts r ON (r.action_id,r.plan_id)=(b.action_id,b.plan_id)
    WHERE b.plan_id=OLD.id AND b.status='in_progress' AND r.outcome='start_requested' AND r.command='start';
  IF prior_reason IS NOT NULL THEN
    IF NEW.completion_reason=prior_reason AND OLD.completion_reason=prior_reason THEN NEW.completion_reason:=NULL; END IF;
    UPDATE assistant_plan_private.bindings SET orphan_pause_reason=NULL WHERE plan_id=OLD.id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER orphan_clear_resumed_reason BEFORE UPDATE OF status ON public.instance_plans FOR EACH ROW
  WHEN (OLD.status='paused' AND NEW.status='in_progress') EXECUTE FUNCTION assistant_plan_private.clear_resumed_orphan_reason();
REVOKE ALL ON FUNCTION assistant_plan_private.clear_resumed_orphan_reason() FROM PUBLIC,anon,authenticated,service_role;

-- Like a manual start, stamp the head at claim time. Ingress with an older
-- repeatable-read snapshot cannot advance it while missing a committed claim.
CREATE FUNCTION assistant_plan_private.stamp_orphan_head() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$ BEGIN
  UPDATE connector_result_private.record_turn_heads SET action_id=action_id
    WHERE (instance_id,action_id)=(NEW.instance_id,NEW.action_id);
  IF NOT FOUND THEN RAISE serialization_failure USING MESSAGE='Orphan origin changed'; END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER orphan_stamp_claim AFTER UPDATE OF claim_id ON assistant_plan_private.orphans FOR EACH ROW
  WHEN (OLD.claim_id IS NULL AND NEW.claim_id IS NOT NULL) EXECUTE FUNCTION assistant_plan_private.stamp_orphan_head();

CREATE FUNCTION assistant_plan_private.stop_superseded_orphan() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE q assistant_plan_private.orphans;
BEGIN
  FOR q IN SELECT * FROM assistant_plan_private.orphans WHERE instance_id=OLD.instance_id AND action_id=OLD.action_id
    AND claim_id IS NOT NULL ORDER BY plan_id LOOP
    PERFORM public.pause_orphan_plan(q.plan_id,q.claim_id,'interrupted');
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER orphan_stop_on_new_head AFTER UPDATE ON connector_result_private.record_turn_heads FOR EACH ROW
  WHEN (NEW.action_id IS DISTINCT FROM OLD.action_id) EXECUTE FUNCTION assistant_plan_private.stop_superseded_orphan();
REVOKE ALL ON FUNCTION assistant_plan_private.stamp_orphan_head(),assistant_plan_private.stop_superseded_orphan()
  FROM PUBLIC,anon,authenticated,service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
