-- Replaces the uninstalled 20261207020000_hr_mcp_bridge on hosted Supabase. Do not replay the legacy version.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Install AFTER market-fit's canonical attendance/payroll domain through
-- 20261207011300_hr_contracts. No alternate HR tables or policy fallback.
DO $$
DECLARE sig text;
BEGIN
  IF to_regprocedure('public.hr_mcp_dispatch(uuid,uuid,uuid,uuid,text,jsonb,boolean)') IS NOT NULL THEN
    RAISE EXCEPTION 'Legacy HR bridge already installed; separate upgrade required';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_trigger t JOIN pg_proc p ON t.tgfoid=p.oid
    WHERE t.tgrelid='public.instance_logs'::regclass AND t.tgname='native_canvas_proof_guard'
      AND t.tgfoid=to_regprocedure('screen_turn_private.guard_native_owner()')
      AND t.tgenabled IN ('O','A') AND NOT t.tgisinternal AND position('assistant_owner_hash' IN p.prosrc)>0) THEN
    RAISE EXCEPTION 'HR requires the protected assistant owner proof' USING ERRCODE='55000';
  END IF;
  FOREACH sig IN ARRAY ARRAY[
    'sales_contract_private.live_turn(uuid,uuid,uuid,text)',
    'screen_turn_private.require_native_head(uuid,uuid,timestamp with time zone,boolean)',
    'public.read_workspace_screen_scope(uuid)',
    'public.site_user_has_effective_access(uuid,uuid)',
    'public.current_user_site_role(uuid)', 'public.current_user_has_site_location_restrictions(uuid)',
    'public.attendance_is_admin(uuid)', 'public.attendance_org_directory(uuid,text,text,text,integer,integer)',
    'public.attendance_hr_roster(uuid,jsonb,boolean)', 'public.hr_contracts(uuid,text,text,integer,uuid)',
    'public.payroll_template_assign(uuid,uuid,uuid,date,date,numeric,text)',
    'public.attendance_open_shifts(uuid,uuid,integer)', 'public.attendance_employee_punches(uuid,uuid,integer)',
    'public.attendance_correction_queue(uuid,uuid,text,timestamp with time zone,uuid)',
    'public.attendance_request_admin_correction(uuid,uuid,timestamp with time zone,text,uuid)',
    'public.attendance_review_correction(uuid,uuid,text,text)'
  ] LOOP
    IF pg_catalog.to_regprocedure(sig) IS NULL THEN
      RAISE EXCEPTION 'HR bridge dependency missing: %',sig USING ERRCODE='55000';
    END IF;
  END LOOP;
  -- The session marker must be server-owned, not just a boolean on a log.
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_trigger WHERE tgrelid='public.instance_logs'::regclass
    AND tgname='assistant_lead_bulk_session_guard' AND tgfoid=to_regprocedure('public.guard_assistant_lead_bulk_session()')
    AND tgenabled IN ('O','A') AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'HR bridge requires the protected interactive session guard' USING ERRCODE='55000';
  END IF;
END $$;

-- One replaceable, short-lived draft per conversation. UNLOGGED by design:
-- don't replicate these transient HR inputs; loss on crash/failover requires
-- a fresh preview. Neither the callers nor the service role can read drafts.
CREATE UNLOGGED TABLE public.hr_mcp_previews (
  instance_id uuid PRIMARY KEY REFERENCES public.remote_instances(id) ON DELETE CASCADE,
  site_id uuid NOT NULL, actor_id uuid NOT NULL, preview_action uuid NOT NULL,
  operation text NOT NULL CHECK (operation IN ('employees.roster_import','contracts.assign_template','corrections.request','corrections.review')),
  items jsonb NOT NULL CHECK (jsonb_typeof(items)='array' AND jsonb_array_length(items) BETWEEN 1 AND 25 AND octet_length(items::text)<=128000),
  nonce uuid NOT NULL, issued_at timestamptz NOT NULL
);
CREATE INDEX hr_mcp_draft_age ON public.hr_mcp_previews(issued_at);
ALTER TABLE public.hr_mcp_previews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.hr_mcp_previews FROM PUBLIC, anon, authenticated, service_role;

-- Hard expiry at dispatch even if cleanup lags. Physical row deletion also
-- runs when the assistant is idle; no cleanup/maintenance on the read path.
CREATE FUNCTION public.hr_mcp_purge_expired() RETURNS void
LANGUAGE sql SET search_path='' AS $$
  DELETE FROM public.hr_mcp_previews WHERE instance_id IN (
    SELECT instance_id FROM public.hr_mcp_previews
    WHERE issued_at <= statement_timestamp() - interval '10 minutes'
    ORDER BY issued_at LIMIT 1000 FOR UPDATE SKIP LOCKED
  )
$$;
REVOKE ALL ON FUNCTION public.hr_mcp_purge_expired() FROM PUBLIC, anon, authenticated, service_role;
-- Run as migration/table owner. Require pg_cron; do not silently install a
-- bridge with indefinite sensitive-data retention when cron is unavailable.
SELECT cron.schedule('hr-mcp-purge-expired','* * * * *','SELECT public.hr_mcp_purge_expired()');

-- Exact shapes even if another service caller bypasses TypeScript. Reject a
-- nested authority field, a model-provided SQL/procedure name, null defaults,
-- and surprising type coercions. Canonical functions still own domain rules.
CREATE FUNCTION public.hr_mcp_check_item(op text, item jsonb) RETURNS void
LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE required text[]; optional text[] := '{}'; k text; v jsonb; t text;
BEGIN
  CASE op
    WHEN 'employees.list' THEN required := '{}'; optional := '{search,status,offset,limit}';
    WHEN 'employees.roster_preflight','employees.roster_import' THEN required := '{name,email,branch}';
    WHEN 'contracts.list' THEN required := '{}'; optional := '{status,offset}';
    WHEN 'contracts.assign_template' THEN required := '{template_id,employee_id,starts,ends,rate,reason}';
    WHEN 'attendance.open_shifts' THEN required := '{}'; optional := '{location_id,offset}';
    WHEN 'attendance.employee_punches' THEN required := '{employee_id}'; optional := '{offset}';
    WHEN 'corrections.list' THEN required := '{}'; optional := '{location_id,status,cursor}';
    WHEN 'corrections.request' THEN required := '{punch_id,proposed_at,reason,request_id}';
    WHEN 'corrections.review' THEN required := '{correction_id,decision,reason}';
    ELSE RAISE EXCEPTION 'Invalid HR operation' USING ERRCODE='22023';
  END CASE;
  IF jsonb_typeof(item) IS DISTINCT FROM 'object' OR NOT item ?& required
     OR item - (required || optional) <> '{}'::jsonb THEN
    RAISE EXCEPTION 'Invalid HR fields' USING ERRCODE='22023';
  END IF;
  FOR k,v IN SELECT * FROM jsonb_each(item) LOOP
    t := item->>k;
    IF v = 'null'::jsonb AND k IN ('branch','email','ends') THEN CONTINUE; END IF;
    IF k IN ('offset','limit','rate') THEN
      IF jsonb_typeof(v) <> 'number' OR (CASE k
        WHEN 'rate' THEN t::numeric <= 0 OR t::numeric > 10000000 OR t::numeric <> round(t::numeric,4)
        WHEN 'limit' THEN t !~ '^[0-9]+$' OR t::numeric NOT BETWEEN 1 AND 100
        ELSE t !~ '^[0-9]+$' OR t::numeric NOT BETWEEN 0 AND
          CASE WHEN op IN ('employees.list','attendance.employee_punches') THEN 2000000 ELSE 1000000 END END)
      THEN RAISE EXCEPTION 'Invalid HR number' USING ERRCODE='22023'; END IF;
    ELSIF k='cursor' THEN
      IF jsonb_typeof(v)<>'object' OR v-ARRAY['requested_at','id'] <> '{}'::jsonb
         OR jsonb_typeof(v->'requested_at') IS DISTINCT FROM 'string' OR jsonb_typeof(v->'id') IS DISTINCT FROM 'string' THEN
        RAISE EXCEPTION 'Invalid HR cursor' USING ERRCODE='22023';
      END IF;
      PERFORM (v->>'id')::uuid;
      t := v->>'requested_at';
    ELSIF jsonb_typeof(v)<>'string' THEN
      RAISE EXCEPTION 'Invalid HR field type' USING ERRCODE='22023';
    ELSIF k IN ('location_id','employee_id','template_id','branch','punch_id','request_id','correction_id') THEN
      PERFORM t::uuid;
    ELSIF k IN ('starts','ends') THEN
      IF t !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN RAISE EXCEPTION 'Invalid HR date' USING ERRCODE='22023'; END IF;
      PERFORM t::date;
    ELSIF (k='search' AND length(t)>160) OR (k='name' AND length(trim(t)) NOT BETWEEN 1 AND 160)
      OR (k='email' AND (length(t)>254 OR t !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'))
      OR (k='reason' AND length(trim(t)) NOT BETWEEN 1 AND (CASE WHEN op='contracts.assign_template' THEN 200 ELSE 500 END))
      OR (k='decision' AND t NOT IN ('approved','rejected'))
      OR (k='status' AND NOT CASE op WHEN 'employees.list' THEN t IN ('active','terminated','all')
        WHEN 'contracts.list' THEN t IN ('active','upcoming','expired','all') ELSE t IN ('pending','approved','rejected','pending_adjustment') END)
    THEN RAISE EXCEPTION 'Invalid HR field' USING ERRCODE='22023'; END IF;
    IF k IN ('cursor','proposed_at') THEN
      IF t !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$' THEN
        RAISE EXCEPTION 'Invalid HR instant' USING ERRCODE='22023';
      END IF;
      PERFORM t::timestamptz;
    END IF;
  END LOOP;
  IF op='contracts.assign_template' AND (item->>'ends')::date < (item->>'starts')::date THEN
    RAISE EXCEPTION 'Invalid HR dates' USING ERRCODE='22023';
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.hr_mcp_check_item(text,jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- Positive, scalar-only allowlist (not a list of PII columns to subtract).
CREATE FUNCTION public.hr_mcp_fields(doc jsonb, keys text[]) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT SET search_path='' AS $$
  SELECT jsonb_object_agg(k,doc->k) FROM unnest(keys) k
    HAVING bool_and(doc ? k AND jsonb_typeof(doc->k) NOT IN ('array','object'))
$$;
REVOKE ALL ON FUNCTION public.hr_mcp_fields(jsonb,text[]) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.hr_mcp_dispatch(p_site uuid,p_proof text,p_instance uuid,p_action uuid,
  p_operation text,p_items jsonb,p_apply boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET timezone='UTC' SET lock_timeout='5s' AS $$
DECLARE
  p_actor constant uuid := auth.uid();
  item jsonb; raw jsonb; per_item jsonb; results jsonb := '[]'; fields text[];
  n integer; page_size integer; row_offset integer; needs_confirmation boolean;
  action_message text; action_created timestamptz; site_role text; blocked jsonb;
  preview_nonce uuid;
BEGIN
  IF p_actor IS NULL OR p_site IS NULL OR p_instance IS NULL OR p_action IS NULL
    OR sales_contract_private.live_turn(p_site,p_instance,p_action,p_proof) IS NOT TRUE THEN
    RAISE EXCEPTION 'HR access denied' USING ERRCODE='42501';
  END IF;
  needs_confirmation := p_operation IN ('employees.roster_import','contracts.assign_template','corrections.request','corrections.review');
  IF p_operation IS NULL OR p_apply IS NULL OR (p_apply AND (NOT needs_confirmation OR p_items IS NOT NULL)) THEN
    RAISE invalid_parameter_value;
  END IF;
  -- A stale pre-lock snapshot cannot prove live authorization. All ordinary
  -- reads and previews take compatible shared locks. License/membership
  -- triggers and BOTH canonical branch-restriction writers take this site
  -- row FOR UPDATE via lock_site_license. The restriction table itself has
  -- no direct DML grants. Actual HR writes take UPDATE up front to avoid a
  -- shared-to-exclusive upgrade in canonical lock_site / pay_lock.
  IF current_setting('transaction_isolation') <> 'read committed' THEN RAISE serialization_failure; END IF;
  IF p_apply THEN
    PERFORM 1 FROM public.sites WHERE id=p_site AND archived_at IS NULL FOR UPDATE;
  ELSE
    PERFORM 1 FROM public.sites WHERE id=p_site AND archived_at IS NULL FOR SHARE;
  END IF;
  IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  PERFORM 1 FROM public.remote_instances WHERE id=p_instance AND site_id=p_site AND user_id=p_actor
    AND is_archived IS NOT TRUE FOR SHARE;
  IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  -- Lock the current turn before its action, in the same order as assistant drafts.
  SELECT created_at INTO action_created FROM public.instance_logs
    WHERE (id,instance_id,site_id,user_id)=(p_action,p_instance,p_site,p_actor);
  IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  PERFORM screen_turn_private.require_native_head(p_instance,p_action,action_created,true);
  SELECT message INTO action_message FROM public.instance_logs
    WHERE id=p_action AND created_at=action_created AND instance_id=p_instance AND site_id=p_site AND user_id=p_actor
      AND log_type='user_action' AND trusted_user_action IS TRUE AND details->>'status'='running'
      AND details->'lead_bulk_user_session'='true'::jsonb
      AND details @> '{"assistant_recovery":{"version":1,"respawnCount":0,"inFlight":true,"inFlightKind":"turn","execution":{"catalogUserSession":true,"callerSource":"interactive","executionMode":"direct"}}}'::jsonb
      AND NOT ((details->'assistant_recovery') ?| ARRAY['lease_token','conversationOnly'])
      AND NOT ((details#>'{assistant_recovery,execution}') ? 'instanceNodeId')
      AND coalesce(details#>'{assistant_recovery,execution,expectedResultsAmount}','1'::jsonb)='1'::jsonb FOR SHARE;
  IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  PERFORM 1 FROM auth.users WHERE id=p_actor AND is_anonymous IS FALSE AND deleted_at IS NULL
    AND (banned_until IS NULL OR banned_until<=clock_timestamp()) FOR SHARE;
  IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  -- A concurrent membership writer can already hold this row and be waiting
  -- for our site lock. Fail closed instead of waiting in reverse lock order.
  IF p_apply THEN
    PERFORM 1 FROM public.site_members WHERE site_id=p_site AND user_id=p_actor ORDER BY id FOR UPDATE NOWAIT;
  ELSE
    PERFORM 1 FROM public.site_members WHERE site_id=p_site AND user_id=p_actor ORDER BY id FOR SHARE NOWAIT;
  END IF;
  PERFORM 1 FROM public.site_ownership WHERE site_id=p_site AND user_id=p_actor FOR SHARE;
  IF public.site_user_has_effective_access(p_site,p_actor) IS DISTINCT FROM true THEN RAISE insufficient_privilege; END IF;
  -- Only PostgREST authenticates the actor. Recheck the proof after taking locks.
  IF sales_contract_private.live_turn(p_site,p_instance,p_action,p_proof) IS NOT TRUE THEN RAISE insufficient_privilege; END IF;
  blocked := public.read_workspace_screen_scope(p_site)->'blocked_screens';
  IF jsonb_typeof(blocked) IS DISTINCT FROM 'array' OR blocked ?| ARRAY['robots','aiWorkspace']
    OR blocked ? (CASE split_part(p_operation,'.',1) WHEN 'employees' THEN 'organizationChart'
      WHEN 'contracts' THEN 'contracts' ELSE 'attendance' END) THEN RAISE insufficient_privilege; END IF;
  site_role := public.current_user_site_role(p_site);
  IF site_role IS NULL OR site_role NOT IN ('owner','admin')
    OR public.current_user_has_site_location_restrictions(p_site) IS DISTINCT FROM false
    OR public.attendance_is_admin(p_site) IS DISTINCT FROM true
    OR (p_operation IN ('contracts.list','contracts.assign_template') AND site_role <> 'owner') THEN
    RAISE insufficient_privilege;
  END IF;

  IF p_apply THEN
    -- Only the locked, protected NEW user's message conveys consent. The rows
    -- come exclusively from the stored draft, never from a caller on apply.
    -- Rollback restores the draft if ANY item or canonical operation fails.
    DELETE FROM public.hr_mcp_previews d
      WHERE d.instance_id=p_instance AND d.site_id=p_site AND d.actor_id=p_actor AND d.operation=p_operation
        AND d.preview_action<>p_action AND d.issued_at<=action_created
        AND d.issued_at>clock_timestamp()-interval '10 minutes'
        AND action_message COLLATE "C"=format('Confirm HR %s (%s): %s',d.operation,jsonb_array_length(d.items),d.nonce)
      RETURNING d.items INTO p_items;
    IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  END IF;
  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR octet_length(p_items::text)>128000 THEN
    RAISE invalid_parameter_value;
  END IF;
  n := jsonb_array_length(p_items);
  IF n NOT BETWEEN 1 AND 25 THEN RAISE invalid_parameter_value; END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    PERFORM public.hr_mcp_check_item(p_operation,item);
  END LOOP;
  IF (NOT needs_confirmation AND p_operation NOT IN ('employees.roster_preflight','attendance.employee_punches') AND n<>1)
    OR (p_operation='attendance.employee_punches' AND (n>5 OR
      (SELECT count(DISTINCT (r->>'employee_id')::uuid) FROM jsonb_array_elements(p_items) r)<>n))
    OR (SELECT count(DISTINCT value) FROM jsonb_array_elements(p_items))<>n THEN RAISE invalid_parameter_value; END IF;
  IF p_operation='corrections.request' AND EXISTS (
    SELECT FROM jsonb_array_elements(p_items) r
      HAVING count(DISTINCT (r->>'punch_id')::uuid)<>n OR count(DISTINCT (r->>'request_id')::uuid)<>n
  ) OR p_operation='corrections.review' AND EXISTS (
    SELECT FROM jsonb_array_elements(p_items) r HAVING count(DISTINCT (r->>'correction_id')::uuid)<>n
  ) THEN RAISE invalid_parameter_value; END IF;
  IF needs_confirmation AND NOT p_apply THEN
    INSERT INTO public.hr_mcp_previews(instance_id,site_id,actor_id,preview_action,operation,items,nonce,issued_at)
      VALUES(p_instance,p_site,p_actor,p_action,p_operation,p_items,gen_random_uuid(),clock_timestamp())
      ON CONFLICT(instance_id) DO UPDATE SET site_id=excluded.site_id,actor_id=excluded.actor_id,
        preview_action=excluded.preview_action,operation=excluded.operation,items=excluded.items,nonce=excluded.nonce,issued_at=excluded.issued_at
      RETURNING nonce INTO preview_nonce;
    RETURN jsonb_build_object('confirmation_message',format('Confirm HR %s (%s): %s',p_operation,n,preview_nonce),'count',n);
  END IF;

  IF p_operation IN ('employees.roster_preflight','employees.roster_import') THEN
    -- Exactly one classifier call so conflicts *within* the batch are seen.
    raw := public.attendance_hr_roster(p_site,p_items,p_apply);
    IF jsonb_typeof(raw) IS DISTINCT FROM 'array' OR jsonb_array_length(raw)<>n THEN RAISE data_exception; END IF;
    FOR item IN SELECT value FROM jsonb_array_elements(raw) LOOP
      IF item NOT IN ('"new"','"created"','"existing"','"pending"','"conflict"','"missing_email"','"invalid_branch"') THEN RAISE data_exception; END IF;
      IF p_apply AND item NOT IN ('"created"','"existing"') THEN RAISE serialization_failure; END IF;
      results := results || jsonb_build_array(jsonb_build_object('outcome',item));
    END LOOP;
    RETURN jsonb_build_object('results',results);
  END IF;

  FOR item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    row_offset := coalesce((item->>'offset')::integer,0);
    CASE p_operation
      WHEN 'employees.list' THEN
        SELECT jsonb_build_object('rows',coalesce(jsonb_agg(jsonb_build_object('id',e.id,'employment_active',e.employment_active,
          'location_id',e.location_id,'manager_id',e.manager_id,'needs_reassignment',e.needs_reassignment) ORDER BY e.ordinality),'[]'))
          INTO per_item FROM public.attendance_org_directory(p_site,coalesce(item->>'search',''),NULL,
            coalesce(item->>'status','active'),row_offset,coalesce((item->>'limit')::integer,20)) WITH ORDINALITY e;
      WHEN 'contracts.list' THEN
        -- hr_contracts -> pay_lock -> lock_site takes FOR UPDATE, even for a
        -- list. Don't weaken payroll's writer lock or fork its full API. Use
        -- only its effective-term view, owner guard above, payroll-local day,
        -- status and bounded page; no pay or personnel fields leave the DB.
        SELECT jsonb_build_object('page_count',count(*)) INTO per_item FROM (
          SELECT 1 FROM attendance_private.pay_terms c
          JOIN public.attendance_employees e ON (e.site_id,e.id)=(c.site_id,c.employee_id)
          JOIN attendance_private.pay_calendars cal ON cal.site_id=c.site_id
          WHERE c.site_id=p_site AND (coalesce(item->>'status','all')='all' OR item->>'status'=
            CASE WHEN c.starts>(statement_timestamp() AT TIME ZONE cal.zone)::date THEN 'upcoming'
                 WHEN c.ends<(statement_timestamp() AT TIME ZONE cal.zone)::date THEN 'expired' ELSE 'active' END)
          ORDER BY c.starts DESC,c.id DESC LIMIT 50 OFFSET row_offset
        ) AS page;
      WHEN 'contracts.assign_template' THEN
        per_item := jsonb_build_object('contract_id',public.payroll_template_assign(p_site,(item->>'template_id')::uuid,
          (item->>'employee_id')::uuid,(item->>'starts')::date,(item->>'ends')::date,(item->>'rate')::numeric,item->>'reason'));
      WHEN 'attendance.open_shifts' THEN
        -- 49 visible + one lookahead from the canonical limit of 50.
        SELECT jsonb_build_object('rows',coalesce(jsonb_agg(jsonb_build_object('employee_id',s.employee_id,'location_id',s.location_id,
          'opened_at',s.opened_at,'time_zone',s.time_zone,'punch_id',s.punch_id) ORDER BY s.ordinality) FILTER (WHERE s.ordinality<=49),'[]'),
          'has_more',count(*)>49) INTO per_item FROM public.attendance_open_shifts(p_site,(item->>'location_id')::uuid,row_offset) WITH ORDINALITY s;
      WHEN 'attendance.employee_punches','corrections.list' THEN
        IF p_operation='attendance.employee_punches' THEN
          raw := public.attendance_employee_punches(p_site,(item->>'employee_id')::uuid,row_offset);
          fields := '{id,action,recordedAt,timeZone}'; page_size := 20;
        ELSE
          raw := public.attendance_correction_queue(p_site,(item->>'location_id')::uuid,item->>'status',
            (item#>>'{cursor,requested_at}')::timestamptz,(item#>>'{cursor,id}')::uuid);
          fields := '{id,employeeId,locationId,punchId,action,originalAt,proposedAt,requestedAt,status,canReview}'; page_size := 25;
        END IF;
        SELECT jsonb_build_object('rows',coalesce(jsonb_agg(public.hr_mcp_fields(value,fields) ORDER BY ordinality)
          FILTER (WHERE ordinality<=page_size),'[]'),'has_more',count(*)>page_size) INTO per_item
          FROM jsonb_array_elements(raw) WITH ORDINALITY;
      WHEN 'corrections.request' THEN
        raw := public.attendance_request_admin_correction(p_site,(item->>'punch_id')::uuid,(item->>'proposed_at')::timestamptz,
          item->>'reason',(item->>'request_id')::uuid);
        per_item := public.hr_mcp_fields(raw,'{id,status}');
      WHEN 'corrections.review' THEN
        raw := public.attendance_review_correction(p_site,(item->>'correction_id')::uuid,item->>'decision',item->>'reason');
        per_item := public.hr_mcp_fields(raw,'{id,status}');
      ELSE RAISE invalid_parameter_value;
    END CASE;
    IF per_item IS NULL THEN RAISE data_exception; END IF;
    results := results || jsonb_build_array(per_item);
  END LOOP;
  RETURN jsonb_build_object('results',results);
EXCEPTION
  WHEN insufficient_privilege THEN RAISE EXCEPTION 'HR access or confirmation denied' USING ERRCODE='42501';
  WHEN serialization_failure OR deadlock_detected OR unique_violation OR lock_not_available THEN RAISE EXCEPTION 'HR state changed' USING ERRCODE='40001';
  WHEN undefined_function OR undefined_table OR undefined_column THEN RAISE EXCEPTION 'HR module unavailable' USING ERRCODE='55000';
  WHEN OTHERS THEN RAISE EXCEPTION 'HR operation rejected' USING ERRCODE='22023';
END $$;
REVOKE ALL ON FUNCTION public.hr_mcp_dispatch(uuid,text,uuid,uuid,text,jsonb,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.hr_mcp_dispatch(uuid,text,uuid,uuid,text,jsonb,boolean) TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;
