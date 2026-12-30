BEGIN;
SET LOCAL lock_timeout='5s';

-- No reusable delegated role, synthetic chat action or arbitrary RPC selector.
-- Only the service can enter this gate. Every insert is consumed by a trigger;
-- CHECK(false) is the fail-closed backstop if triggers are ever disabled.
CREATE TABLE assistant_business_private.summary_gate (
  site uuid, actor uuid, instance uuid, requirement uuid, session_id uuid,
  worker text, generation integer, lease text, tool text, payload jsonb, CHECK(false)
);
ALTER TABLE assistant_business_private.summary_gate ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON assistant_business_private.summary_gate FROM PUBLIC,anon,authenticated,service_role;
GRANT INSERT ON assistant_business_private.summary_gate TO service_role;

CREATE FUNCTION assistant_business_private.check_summary() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE envelope jsonb; args jsonb;
BEGIN
  -- Summary data may be retained by the objective. As for live Ask, require
  -- the actor's own instance, not merely a shared runner's execution grant.
  IF current_user<>'service_role' OR current_setting('role') IS DISTINCT FROM 'service_role'
    OR current_setting('transaction_isolation')<>'read committed' OR NEW.tool IS NULL
    OR jsonb_typeof(NEW.payload) IS DISTINCT FROM 'object' OR octet_length(NEW.payload::text)>1024
    OR NEW.payload ?| ARRAY['apply','save','approved'] OR NEW.payload->>'action' IS NULL
    OR NEW.payload->>'action'='create_draft' OR NEW.tool NOT IN ('hr_jobs','hr_candidates','hr_applications',
      'hr_interviews','hr_offers','sales_contracts','sales_contract_review','sales_contract_draft','sales_contract_billing')
    THEN RAISE insufficient_privilege; END IF;
  IF public.assert_requirement_runner_actor(NEW.requirement,NEW.worker,NEW.generation,NEW.session_id,
      NEW.site,NEW.actor,NEW.instance)->>'state' IS DISTINCT FROM 'owner' THEN RAISE insufficient_privilege; END IF;
  -- The assertion holds the requirement, mapping, instance and session locks.
  SELECT (h.snapshot#>>'{pending,call,arguments}')::jsonb INTO envelope FROM public.harness_sessions h
    WHERE (h.id,h.site_id,h.user_id,h.lease_owner)=(NEW.session_id,NEW.site,NEW.actor,NEW.lease)
      AND h.lease_expires_at>clock_timestamp() AND h.snapshot->>'status'='running'
      AND h.snapshot#>>'{request,requirementId}'=NEW.requirement::text
      AND h.snapshot#>>'{pending,call,name}'='tools';
  IF NOT FOUND OR envelope->>'name' IS DISTINCT FROM NEW.tool OR envelope->>'action' IS DISTINCT FROM 'call'
    OR envelope ?| ARRAY['tool_origin','connector_id'] THEN RAISE insufficient_privilege; END IF;
  args:=(envelope->>'args')::jsonb-'thought_process';
  IF NEW.tool='hr_offers' AND args->>'action' IN ('review_hire','review_contract') THEN
    args:=jsonb_set(args,'{action}','"handoff_pending"');
  END IF;
  IF args IS DISTINCT FROM NEW.payload THEN RAISE insufficient_privilege; END IF;
  RETURN NEW;
END $$;

-- Contract reads run as the actor under normal RLS. Never return bodies,
-- recipient identities, amounts, candidate records or writable draft handles.
CREATE FUNCTION assistant_business_private.read_summary() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' SET role=authenticated SET row_security=on AS $$
DECLARE
  sc jsonb; blocked jsonb; answer jsonb; input jsonb:=NEW.payload; op text:=NEW.payload->>'action';
  wanted uuid; rev int; previous_rev int; skip_rows int:=coalesce((NEW.payload->>'offset')::int,0);
  from_day date; to_day date; contract public.sales_contracts; old_body text; screen text;
  claims text:=jsonb_build_object('sub',NEW.actor,'role','authenticated','is_anonymous',false)::text;
BEGIN
  -- The invoker restores all request settings after this statement. On error
  -- PostgreSQL rolls back the complete statement including local settings.
  PERFORM set_config('request.jwt.claims',claims,true),set_config('request.jwt.claim',claims,true),
    set_config('request.jwt.claim.sub',NEW.actor::text,true),set_config('request.jwt.claim.role','authenticated',true),
    set_config('request.headers','{}',true),set_config('request.cookies','{}',true);
  IF current_user<>'authenticated' OR current_setting('role') IS DISTINCT FROM 'authenticated'
    OR auth.uid() IS DISTINCT FROM NEW.actor OR auth.role() IS DISTINCT FROM 'authenticated'
    OR auth.jwt()->>'is_anonymous' IS DISTINCT FROM 'false' OR NOT row_security_active('public.remote_instances')
    OR NOT EXISTS(SELECT FROM public.remote_instances i WHERE (i.id,i.site_id,i.user_id)=(NEW.instance,NEW.site,NEW.actor)
      AND i.is_archived IS FALSE) THEN RAISE insufficient_privilege; END IF;
  sc:=public.read_workspace_screen_scope(NEW.site); blocked:=sc->'blocked_screens';
  IF sc->>'actor_id' IS DISTINCT FROM NEW.actor::text OR sc->>'site_id' IS DISTINCT FROM NEW.site::text
    OR sc->'location_restricted' IS DISTINCT FROM 'false'::jsonb OR coalesce(sc->>'role','') NOT IN ('owner','admin')
    OR jsonb_typeof(blocked) IS DISTINCT FROM 'array' OR blocked ?| ARRAY['aiWorkspace','robots','requirements']
    THEN RAISE insufficient_privilege; END IF;
  IF left(NEW.tool,3)='hr_' THEN
    screen:=CASE NEW.tool WHEN 'hr_jobs' THEN 'hrJobs' WHEN 'hr_applications' THEN 'hrApplications'
      WHEN 'hr_interviews' THEN 'hrInterviews' WHEN 'hr_candidates' THEN 'hrCandidates' WHEN 'hr_offers' THEN 'hrOffers' END;
    IF screen IS NULL OR sc->>'role'<>'owner' OR blocked ?| ARRAY['recruitment',screen] THEN RAISE insufficient_privilege; END IF;
    RETURN NEW; -- Only the final aggregate trigger may read private hiring rows.
  END IF;
  IF blocked ? 'salesContracts' OR public.sales_contract_access(NEW.site) IS NOT TRUE
    OR NOT row_security_active('public.sales_contracts') OR skip_rows NOT BETWEEN 0 AND 10000 THEN RAISE insufficient_privilege; END IF;
  IF NEW.tool='sales_contracts' AND op IN ('list','get','renewals_due','for_quote') THEN
    IF op='get' THEN wanted:=(input->>'id')::uuid;
      IF wanted IS NULL THEN RAISE invalid_parameter_value; END IF;
    ELSIF op='renewals_due' THEN
      from_day:=(input->>'from')::date; to_day:=(input->>'to')::date;
      IF from_day IS NULL OR to_day IS NULL OR to_day-from_day NOT BETWEEN 0 AND 90 THEN RAISE invalid_parameter_value; END IF;
    ELSIF op='for_quote' AND input->>'quotation_id' IS NULL THEN RAISE invalid_parameter_value; END IF;
    WITH page AS (
      SELECT c.id,c.revision,c.status,c.renewal,c.quotation_id IS NOT NULL has_quote,
        (op<>'for_quote' AND c.subscription_id IS NOT NULL) has_subscription,
        public.contract_progress(NEW.site,c.id,c.revision)->>'state' signing,
        row_number() OVER (ORDER BY CASE WHEN op<>'for_quote' THEN c.renewal END,c.id) n
      FROM public.sales_contracts c WHERE c.site_id=NEW.site AND (wanted IS NULL OR c.id=wanted)
        AND (op<>'for_quote' OR c.quotation_id=(input->>'quotation_id')::uuid)
        AND (from_day IS NULL OR c.renewal BETWEEN from_day AND to_day)
        AND (input->>'status' IS NULL OR c.status=input->>'status') ORDER BY n LIMIT 21 OFFSET skip_rows
    ) SELECT jsonb_build_object('rows',coalesce(jsonb_agg(to_jsonb(p)-'n' ORDER BY n) FILTER(WHERE n<=skip_rows+20),'[]'),
      'more',count(*)>20) INTO answer FROM page p;
  ELSIF NEW.tool='sales_contract_draft' AND op='templates' THEN
    IF blocked ? 'contractTemplates' OR NOT row_security_active('public.sales_contract_library')
      OR coalesce(length(trim(input->>'search')),0) NOT BETWEEN 1 AND 120 THEN RAISE insufficient_privilege; END IF;
    WITH page AS (
      SELECT l.title,l.revision,count(*) OVER(PARTITION BY l.title)>1 ambiguous,row_number() OVER(ORDER BY l.title,l.id) n
      FROM public.sales_contract_library l WHERE l.site_id=NEW.site AND l.status='approved' AND l.kind='template'
        AND strpos(lower(l.title),lower(trim(input->>'search')))>0 ORDER BY n LIMIT 21 OFFSET skip_rows
    ) SELECT jsonb_build_object('rows',coalesce(jsonb_agg(to_jsonb(p)-'n' ORDER BY n) FILTER(WHERE n<=skip_rows+20),'[]'),
      'more',count(*)>20) INTO answer FROM page p;
  ELSIF NEW.tool='sales_contract_draft' AND op='preview' THEN
    wanted:=(input->>'quotation_id')::uuid;
    IF NOT row_security_active('public.quotations') OR NOT EXISTS(SELECT FROM public.quotations q WHERE q.site_id=NEW.site
      AND q.id=wanted AND q.purpose='sales' AND q.status='accepted' AND q.lead_id IS NOT NULL
      AND (q.valid_until IS NULL OR q.valid_until>now())) THEN RAISE insufficient_privilege; END IF;
    answer:=jsonb_build_object('path','/contracts/new?quote='||wanted,'saved',false);
  ELSE
    rev:=(input->>'revision')::int;
    SELECT * INTO STRICT contract FROM public.sales_contracts c WHERE c.site_id=NEW.site AND c.id=(input->>'id')::uuid AND c.revision=rev;
    IF NEW.tool='sales_contract_review' AND op IN ('check','summarize','compare') THEN
      answer:=jsonb_build_object('revision',rev,'characters',length(contract.body),'unresolved',strpos(contract.body,'{{')>0,
        'recipients',cardinality(contract.recipients));
      IF op='compare' THEN
        previous_rev:=(input->>'previous')::int;
        IF NOT row_security_active('public.sales_contract_versions') THEN RAISE insufficient_privilege; END IF;
        SELECT v.snapshot->>'body' INTO STRICT old_body FROM public.sales_contract_versions v
          WHERE v.site_id=NEW.site AND v.contract_id=contract.id AND v.revision=previous_rev AND previous_rev<rev;
        answer:=answer||jsonb_build_object('changed',contract.body IS DISTINCT FROM old_body);
      END IF;
    ELSIF NEW.tool='sales_contract_review' AND op='prepare_send' THEN
      answer:=jsonb_build_object('id',contract.id,'revision',rev,'status',contract.status,
        'signing',public.contract_progress(NEW.site,contract.id,rev)->>'state','empty_body',contract.body !~ '[^[:space:]]',
        'unresolved',strpos(contract.body,'{{')>0,'recipients',cardinality(contract.recipients),
        'roles',jsonb_array_length(contract.signing_layout),'invalid_recipient',EXISTS(SELECT FROM unnest(contract.recipients) r
          WHERE r IS NULL OR r !~ '[^[:space:]]' OR length(trim(r))>120));
    ELSIF NEW.tool='sales_contract_draft' AND op='propose_revision' AND contract.status='draft' THEN
      answer:=jsonb_build_object('path','/contracts/'||contract.id,'saved',false);
    ELSIF NEW.tool='sales_contract_billing' AND op='status' THEN
      IF NOT row_security_active('public.sales') THEN RAISE insufficient_privilege; END IF;
      answer:=sales_contract_private.billing_counts(NEW.site,contract.id,rev);
      IF answer IS NULL THEN
        SELECT jsonb_build_object('linked',contract.subscription_id IS NOT NULL,'issued',count(*),
          'outstanding',count(*) FILTER(WHERE x.amount_due>0),'currency',CASE WHEN count(DISTINCT x.currency)=1 AND count(x.currency)=count(*) THEN min(x.currency) END)
          INTO answer FROM public.sales x WHERE x.site_id=NEW.site AND x.subscription_id=contract.subscription_id
          AND x.lead_id=contract.lead_id AND x.status NOT IN ('cancelled','refunded');
      END IF;
    ELSE RAISE invalid_parameter_value; END IF;
  END IF;
  PERFORM set_config('assistant_business.summary',answer::text,true);
  RETURN NULL;
END $$;

-- The recruitment schema has no direct authenticated SELECT. Match its
-- native owner-only projection, including small-count suppression. No rows,
-- names, IDs or arbitrary queries can be returned by this gate.
CREATE FUNCTION assistant_business_private.recruitment_summary() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET timezone='UTC' AS $$
DECLARE
  input jsonb:=NEW.payload; op text:=NEW.payload->>'action'; selected text:=NEW.payload->>'opening';
  department_name text:=NEW.payload->>'department'; branch_name text:=NEW.payload->>'branch';
  horizon integer:=coalesce((NEW.payload->>'days')::integer,7); ids uuid[]; answer jsonb; amount bigint;
BEGIN
  IF auth.uid() IS DISTINCT FROM NEW.actor OR auth.role() IS DISTINCT FROM 'authenticated'
    OR auth.jwt()->>'is_anonymous' IS DISTINCT FROM 'false' OR current_setting('role') IS DISTINCT FROM 'service_role'
    OR public.site_user_has_effective_access(NEW.site,NEW.actor) IS NOT TRUE THEN RAISE insufficient_privilege; END IF;
  PERFORM recruitment_private.authorize(NEW.site);
  IF input-ARRAY['action','opening','department','branch','days']<>'{}' OR horizon NOT BETWEEN 1 AND 90
    OR (input?'days' AND op NOT IN ('upcoming','expiring'))
    OR (NEW.tool='hr_candidates' AND input<>jsonb_build_object('action',op))
    OR (input?'opening' AND (selected IS NULL OR selected !~ '^[a-z0-9][a-z0-9-]{1,62}$'))
    OR (input?'department' AND (department_name IS NULL OR length(trim(department_name)) NOT BETWEEN 1 AND 120))
    OR (input?'branch' AND (branch_name IS NULL OR length(trim(branch_name)) NOT BETWEEN 1 AND 120)) THEN RAISE invalid_parameter_value; END IF;
  SELECT array_agg(j.id) INTO ids FROM recruitment_private.openings j JOIN public.locations l
    ON (l.site_id,l.id)=(NEW.site,j.branch) WHERE j.site_id=NEW.site AND (selected IS NULL OR j.slug=selected)
      AND (department_name IS NULL OR lower(j.department)=lower(department_name)) AND (branch_name IS NULL OR lower(l.name)=lower(branch_name));
  IF NEW.tool='hr_jobs' AND op='list' THEN
    SELECT count(*) INTO amount FROM recruitment_private.openings j WHERE j.site_id=NEW.site AND j.id=ANY(ids) AND j.state='Open';
  ELSIF NEW.tool='hr_applications' AND op='stage_counts' THEN
    SELECT jsonb_object_agg(q.stage,CASE WHEN q.total>=5 THEN q.total END) INTO answer FROM (
      SELECT a.stage,count(*) total FROM recruitment_private.applications a WHERE a.site_id=NEW.site AND a.job=ANY(ids) GROUP BY a.stage
    ) q;
    answer:='{"Applied":null,"Screening":null,"Interview":null,"Offer":null,"Hired":null,"Rejected":null,"Withdrawn":null,"Declined":null}'::jsonb || coalesce(answer,'{}');
  ELSIF NEW.tool='hr_applications' AND op='overdue' THEN
    SELECT count(*) INTO amount FROM recruitment_private.applications a WHERE a.site_id=NEW.site AND a.job=ANY(ids)
      AND a.stage='Applied' AND a.created<now()-interval '48 hours';
  ELSIF NEW.tool='hr_candidates' AND op='pool_counts' THEN
    SELECT count(*) INTO amount FROM recruitment_private.talent_pool a JOIN recruitment_private.candidates c
      ON (c.site_id,c.id)=(a.site_id,a.candidate) WHERE a.site_id=NEW.site AND c.consent;
  ELSIF NEW.tool='hr_interviews' AND op IN ('upcoming','feedback_due') THEN
    SELECT count(*) INTO amount FROM recruitment_private.interviews i JOIN recruitment_private.applications a
      ON (a.site_id,a.id)=(i.site_id,i.application) WHERE i.site_id=NEW.site AND a.job=ANY(ids) AND a.stage='Interview'
      AND NOT i.cancelled AND CASE WHEN op='upcoming' THEN i.starts BETWEEN now() AND now()+make_interval(days=>horizon)
        ELSE i.ends<=now() AND i.rating IS NULL END;
  ELSIF NEW.tool='hr_offers' AND op IN ('expiring','handoff_pending') THEN
    SELECT count(*) INTO amount FROM recruitment_private.offers o JOIN recruitment_private.applications a
      ON (a.site_id,a.id)=(o.site_id,o.application) WHERE o.site_id=NEW.site AND a.job=ANY(ids) AND a.stage='Offer'
      AND CASE WHEN op='expiring' THEN o.state='Sent' AND o.expires BETWEEN current_date AND current_date+horizon ELSE o.state='Accepted' END;
  ELSE RAISE invalid_parameter_value; END IF;
  answer:=coalesce(answer,jsonb_build_object('count',CASE WHEN amount>=5 THEN amount END));
  PERFORM set_config('assistant_business.summary',answer::text,true);
  RETURN NULL;
END $$;

CREATE TRIGGER a_claim BEFORE INSERT ON assistant_business_private.summary_gate FOR EACH ROW
  EXECUTE FUNCTION assistant_business_private.check_summary();
CREATE TRIGGER b_actor BEFORE INSERT ON assistant_business_private.summary_gate FOR EACH ROW
  EXECUTE FUNCTION assistant_business_private.read_summary();
CREATE TRIGGER c_recruitment BEFORE INSERT ON assistant_business_private.summary_gate FOR EACH ROW
  EXECUTE FUNCTION assistant_business_private.recruitment_summary();
REVOKE ALL ON FUNCTION assistant_business_private.check_summary(),assistant_business_private.read_summary(),
  assistant_business_private.recruitment_summary() FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.requirement_business_summary(p_site uuid,p_actor uuid,p_instance uuid,p_requirement uuid,
  p_session uuid,p_worker text,p_generation integer,p_lease text,p_tool text,p_input jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' SET timezone='UTC' SET lock_timeout='3s' AS $$
DECLARE answer jsonb; saved text[]:='{}';
  keys text[]:=ARRAY['request.jwt.claims','request.jwt.claim','request.jwt.claim.sub','request.jwt.claim.role',
    'request.headers','request.cookies','assistant_business.summary'];
BEGIN
  IF current_user<>'service_role' OR current_setting('role') IS DISTINCT FROM 'service_role' THEN RAISE insufficient_privilege; END IF;
  FOR k IN 1..cardinality(keys) LOOP saved:=array_append(saved,coalesce(current_setting(keys[k],true),'')); END LOOP;
  PERFORM set_config('assistant_business.summary','',true);
  INSERT INTO assistant_business_private.summary_gate VALUES(p_site,p_actor,p_instance,p_requirement,p_session,p_worker,
    p_generation,p_lease,p_tool,p_input);
  answer:=current_setting('assistant_business.summary')::jsonb;
  FOR k IN 1..cardinality(keys) LOOP PERFORM set_config(keys[k],saved[k],true); END LOOP;
  RETURN answer;
END $$;
REVOKE ALL ON FUNCTION public.requirement_business_summary(uuid,uuid,uuid,uuid,uuid,text,integer,text,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.requirement_business_summary(uuid,uuid,uuid,uuid,uuid,text,integer,text,text,jsonb) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;