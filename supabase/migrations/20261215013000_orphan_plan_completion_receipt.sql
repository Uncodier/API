-- A completed orphan retires its claim in zz_orphan_plan_guard. Witness only the
-- matching last step in that SAME transaction, without retaining prompts or outputs.
BEGIN;
SET LOCAL lock_timeout='5s';
CREATE TABLE assistant_plan_private.completed_orphans (
  plan_id uuid PRIMARY KEY REFERENCES public.instance_plans(id) ON DELETE CASCADE,
  claim_id uuid NOT NULL, step_id text NOT NULL,
  site_id uuid NOT NULL, instance_id uuid NOT NULL, user_id uuid NOT NULL
);
ALTER TABLE assistant_plan_private.completed_orphans ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON assistant_plan_private.completed_orphans FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION assistant_plan_private.witness_orphan_completion() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE q assistant_plan_private.orphans; final_step text;
BEGIN
  -- Public plan status and step JSON are not authority. This trigger executes
  -- before zz_orphan_plan_guard; rejection by that guard also rolls back this insert.
  IF NOT assistant_plan_private.orphan_server() OR NEW.completed_at IS NULL OR jsonb_typeof(OLD.steps) IS DISTINCT FROM 'array'
    OR jsonb_typeof(NEW.steps) IS DISTINCT FROM 'array' THEN RETURN NEW; END IF;
  SELECT * INTO q FROM assistant_plan_private.orphans o WHERE (o.plan_id,o.instance_id,o.site_id,o.user_id)=
    (OLD.id,OLD.instance_id,OLD.site_id,OLD.user_id) AND o.claim_id IS NOT NULL;
  IF NOT FOUND OR EXISTS(SELECT FROM assistant_plan_private.bindings WHERE plan_id=OLD.id) OR
    EXISTS(SELECT FROM jsonb_array_elements(NEW.steps) x WHERE x->>'status' IS DISTINCT FROM 'completed') OR
    (SELECT count(*) FROM jsonb_array_elements(OLD.steps) x WHERE x->>'status' IS DISTINCT FROM 'completed')<>1 THEN RETURN NEW; END IF;
  SELECT x->>'id' INTO final_step FROM jsonb_array_elements(OLD.steps) x WHERE x->>'status'='in_progress'
    AND x#>>'{result,assistant_execution,orphan_plan_claim_id}'=q.claim_id::text
    AND x#>>'{result,assistant_execution,state}' IN ('running','exhausted');
  IF final_step IS NOT NULL AND EXISTS(SELECT FROM jsonb_array_elements(NEW.steps) x WHERE x->>'id'=final_step AND x->>'status'='completed') THEN
    INSERT INTO assistant_plan_private.completed_orphans VALUES(q.plan_id,q.claim_id,final_step,q.site_id,q.instance_id,q.user_id);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER zy_witness_orphan_completion BEFORE UPDATE OF status ON public.instance_plans FOR EACH ROW
  WHEN (OLD.status='in_progress' AND NEW.status='completed') EXECUTE FUNCTION assistant_plan_private.witness_orphan_completion();

-- An edit or reopening permanently invalidates the old terminal acknowledgement.
CREATE FUNCTION assistant_plan_private.forget_orphan_completion() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$ BEGIN
  DELETE FROM assistant_plan_private.completed_orphans WHERE plan_id=OLD.id;
  RETURN NULL;
END $$;
CREATE TRIGGER orphan_forget_completion AFTER UPDATE ON public.instance_plans FOR EACH ROW
  WHEN (OLD.status='completed') EXECUTE FUNCTION assistant_plan_private.forget_orphan_completion();

CREATE FUNCTION public.read_orphan_plan_completion(p_plan_id uuid,p_claim_id uuid,p_step_id text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT EXISTS(SELECT FROM assistant_plan_private.completed_orphans r JOIN public.instance_plans p
    ON (p.id,p.site_id,p.instance_id,p.user_id)=(r.plan_id,r.site_id,r.instance_id,r.user_id)
    WHERE (r.plan_id,r.claim_id,r.step_id)=(p_plan_id,p_claim_id,p_step_id) AND p.status='completed');
$$;
REVOKE ALL ON FUNCTION assistant_plan_private.witness_orphan_completion(),assistant_plan_private.forget_orphan_completion(),
  public.read_orphan_plan_completion(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.read_orphan_plan_completion(uuid,uuid,text) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
