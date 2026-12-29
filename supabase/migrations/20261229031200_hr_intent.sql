BEGIN;
SET LOCAL lock_timeout='5s';
CREATE OR REPLACE FUNCTION public.hr_mcp_dispatch(p_site uuid,p_proof text,p_instance uuid,p_action uuid,
  p_operation text,p_items jsonb,p_apply boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET timezone='UTC' SET lock_timeout='5s' AS $$
DECLARE
  p_actor constant uuid := auth.uid();
  item jsonb; raw jsonb; per_item jsonb; results jsonb := '[]'; fields text[];
  n integer; page_size integer; row_offset integer; needs_confirmation boolean;
  action_created timestamptz; site_role text; blocked jsonb;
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
  PERFORM 1 FROM public.instance_logs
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
    -- Only the next live turn may apply the proposal. The rows
    -- come exclusively from the stored draft, never from a caller on apply.
    -- Rollback restores the draft if ANY item or canonical operation fails.
    DELETE FROM public.hr_mcp_previews d
      WHERE d.instance_id=p_instance AND d.site_id=p_site AND d.actor_id=p_actor AND d.operation=p_operation
        AND d.preview_action<>p_action AND d.issued_at<=action_created
        AND d.issued_at>clock_timestamp()-interval '10 minutes'
        AND assistant_review_private.next_turn(p_site,p_actor,p_instance,d.preview_action,p_action)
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
    RETURN jsonb_build_object('requires_confirmation',true,'count',n);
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

CREATE OR REPLACE FUNCTION public.hr_mcp_onboard(p_site uuid,p_proof text,p_instance uuid,p_action uuid,
  p_operation text,p_items jsonb,p_apply boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET timezone='UTC' SET lock_timeout='5s' AS $$
DECLARE
  p_actor constant uuid := auth.uid();
  item jsonb; person jsonb; terms jsonb; challenge uuid;
  template_id uuid; employee uuid; assigned uuid; admitted timestamptz;
BEGIN
  IF p_operation IS DISTINCT FROM 'contracts.onboard' OR p_apply IS NULL OR (p_apply AND p_items IS NOT NULL)
    THEN RAISE invalid_parameter_value; END IF;
  IF sales_contract_private.live_turn(p_site,p_instance,p_action,p_proof) IS NOT TRUE THEN RAISE insufficient_privilege; END IF;
  -- Take the writer lock up front, then run the actual owner-only bridge to
  -- recheck membership, location, live account and trusted interactive action.
  PERFORM FROM public.sites WHERE id=p_site AND archived_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  PERFORM public.hr_mcp_dispatch(p_site,p_proof,p_instance,p_action,'contracts.list','[{}]',false);
  SELECT created_at INTO STRICT admitted FROM public.instance_logs
    WHERE (site_id,user_id,instance_id,id)=(p_site,p_actor,p_instance,p_action);
  IF p_apply THEN
    DELETE FROM public.hr_mcp_previews d WHERE (site_id,actor_id,instance_id,operation)=(p_site,p_actor,p_instance,p_operation)
      AND d.preview_action<>p_action AND d.issued_at<=admitted AND d.issued_at>clock_timestamp()-interval '10 minutes'
      AND assistant_review_private.next_turn(p_site,p_actor,p_instance,d.preview_action,p_action)
      RETURNING d.items INTO p_items;
    IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  END IF;
  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items)<>1 THEN RAISE invalid_parameter_value; END IF;
  item:=p_items->0;
  IF jsonb_typeof(item->'template') IS DISTINCT FROM 'string' OR length(trim(item->>'template')) NOT BETWEEN 1 AND 80
    OR item->>'email' IS NULL OR (NOT p_apply AND item?'bound_template') THEN RAISE invalid_parameter_value; END IF;
  person:=item-ARRAY['template','bound_template','starts','ends','rate','reason'];
  PERFORM public.hr_mcp_check_item('employees.roster_import',person);
  SELECT t.id INTO STRICT template_id FROM attendance_private.pay_templates t
    WHERE t.site_id=p_site AND t.label=item->>'template' FOR SHARE;
  IF p_apply AND template_id IS DISTINCT FROM (item->>'bound_template')::uuid THEN RAISE serialization_failure; END IF;
  -- Validate with the existing exact date/rate/reason rules before staging.
  -- No employee reference is accepted from the caller or used for assignment.
  terms:=(item-ARRAY['template','bound_template','name','email','branch'])||jsonb_build_object('template_id',template_id,'employee_id',gen_random_uuid());
  PERFORM public.hr_mcp_check_item('contracts.assign_template',terms);
  IF public.current_user_site_role(p_site) IS DISTINCT FROM 'owner'
    OR (public.read_workspace_screen_scope(p_site)->'blocked_screens' ? 'organizationChart') IS DISTINCT FROM false
    THEN RAISE insufficient_privilege; END IF;
  IF public.attendance_hr_roster(p_site,jsonb_build_array(person),false) IS DISTINCT FROM '["new"]'::jsonb THEN RAISE serialization_failure; END IF;
  IF NOT p_apply THEN
    INSERT INTO public.hr_mcp_previews(instance_id,site_id,actor_id,preview_action,operation,items,nonce,issued_at)
      VALUES(p_instance,p_site,p_actor,p_action,p_operation,jsonb_build_array(item||jsonb_build_object('bound_template',template_id)),gen_random_uuid(),clock_timestamp())
      ON CONFLICT(instance_id) DO UPDATE SET site_id=excluded.site_id,actor_id=excluded.actor_id,preview_action=excluded.preview_action,
        operation=excluded.operation,items=excluded.items,nonce=excluded.nonce,issued_at=excluded.issued_at RETURNING nonce INTO challenge;
    RETURN jsonb_build_object('count',1,'requires_confirmation',true);
  END IF;
  IF public.attendance_hr_roster(p_site,jsonb_build_array(person),true) IS DISTINCT FROM '["created"]'::jsonb THEN RAISE serialization_failure; END IF;
  SELECT e.id INTO STRICT employee FROM attendance_private.invites v JOIN public.attendance_employees e
    ON (e.site_id,e.id)=(v.site_id,v.employee_id) WHERE v.site_id=p_site AND v.email=lower(trim(person->>'email'))
      AND e.employment_active AND e.display_name=trim(person->>'name') AND e.location_id IS NOT DISTINCT FROM (person->>'branch')::uuid FOR UPDATE;
  assigned:=public.payroll_template_assign(p_site,template_id,employee,(terms->>'starts')::date,(terms->>'ends')::date,
    (terms->>'rate')::numeric,terms->>'reason');
  IF assigned IS NULL THEN RAISE serialization_failure; END IF;
  RETURN '{"results":[{"outcome":"created"}]}'::jsonb;
EXCEPTION
  WHEN insufficient_privilege THEN RAISE EXCEPTION 'HR access or confirmation denied' USING ERRCODE='42501';
  WHEN serialization_failure OR lock_not_available OR deadlock_detected OR unique_violation THEN RAISE EXCEPTION 'HR state changed' USING ERRCODE='40001';
  WHEN OTHERS THEN RAISE EXCEPTION 'HR operation rejected' USING ERRCODE='22023';
END $$;

NOTIFY pgrst, 'reload schema';
COMMIT;
