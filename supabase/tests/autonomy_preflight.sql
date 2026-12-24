-- Operator preflight BEFORE the five AA/RA candidates. Does not acquire a
-- claim, invoke a worker, read prompts, change a status or authorize rollout.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL search_path = pg_catalog;

DO $$
DECLARE dependency text;
BEGIN
  FOREACH dependency IN ARRAY ARRAY[
    'public.assert_agent_requirement_run(uuid,text,integer,uuid,boolean,integer)',
    'public.finish_agent_requirement_cycle(uuid,text,integer,uuid,text,text,text,text)',
    'public.requirement_budget_observation(uuid)',
    'public.reserve_agent_requirement_credits(uuid,text,integer,uuid,uuid,numeric)',
    'public.deduct_credits(uuid,numeric,text,text,jsonb)',
    'public.load_ready_pending_work(integer)'
  ] LOOP
    IF to_regprocedure(dependency) IS NULL THEN RAISE EXCEPTION 'Missing dependency: %',dependency; END IF;
  END LOOP;
  PERFORM budget,cron_lock_active,cron_lock_run_id,cron_lock_expires_at,metadata FROM public.requirements LIMIT 0;
  PERFORM version,snapshot,lease_owner,lease_expires_at,sandbox_cleanup_token FROM public.harness_sessions LIMIT 0;
  PERFORM requirement_id,applied_at FROM public.requirement_commands LIMIT 0;
  PERFORM site_id,session_id,requirement_id,amount,event_id,state FROM public.harness_model_credit_reservations LIMIT 0;
  PERFORM credits_available,account_balance FROM public.billing LIMIT 0;
  PERFORM trusted_user_action,details FROM public.instance_logs LIMIT 0;
  PERFORM actor_verified,claimed_at FROM public.instance_pending_work LIMIT 0;
END $$;

-- Evidence for manual reconciliation only. A matching log is not proof of
-- workflow acceptance. A missing log is not proof of a pre-dispatch failure.
WITH duplicates AS (
  SELECT instance_id FROM public.instance_pending_work WHERE status='claimed'
    GROUP BY instance_id HAVING count(*)>1
)
SELECT w.instance_id,w.site_id,w.id AS claim_id,w.claimed_at,w.actor_verified,
       a.id IS NOT NULL AS has_scoped_action,
       CASE WHEN a.details->>'status' IN ('running','completed','failed','stopped','paused','cancelled')
         THEN a.details->>'status' ELSE 'unconfirmed' END AS action_status
FROM public.instance_pending_work w JOIN duplicates USING(instance_id)
LEFT JOIN public.instance_logs a ON a.id=w.id AND a.instance_id=w.instance_id AND a.site_id=w.site_id
  AND a.user_id=w.user_id AND a.log_type='user_action' AND a.trusted_user_action
  AND a.details->>'prompt_source' IN ('assistant_route','pending_work')
WHERE w.status='claimed' ORDER BY w.instance_id,w.created_at,w.id;

DO $$ BEGIN
  IF EXISTS (SELECT FROM public.instance_pending_work WHERE status='claimed' GROUP BY instance_id HAVING count(*)>1)
    THEN RAISE EXCEPTION 'Multiple pending claims: stop and reconcile'; END IF;
END $$;
ROLLBACK;