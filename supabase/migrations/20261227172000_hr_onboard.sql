BEGIN;
SET LOCAL lock_timeout='5s';
-- Share the existing one-preview-per-instance slot and expiry job. The old
-- dispatcher still rejects onboard; only this single-person RPC can consume it.
ALTER TABLE public.hr_mcp_previews DROP CONSTRAINT hr_mcp_previews_operation_check,
  ADD CONSTRAINT hr_mcp_previews_operation_check CHECK (operation IN
    ('employees.roster_import','contracts.assign_template','corrections.request','corrections.review','contracts.onboard'));

CREATE FUNCTION public.hr_mcp_onboard(p_site uuid,p_actor uuid,p_instance uuid,p_action uuid,
  p_operation text,p_items jsonb,p_apply boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET timezone='UTC' SET lock_timeout='5s'
SET request.jwt.claims='' SET request.jwt.claim='' SET request.jwt.claim.sub='' SET request.jwt.claim.role=''
SET request.headers='{}' SET request.cookies='{}' AS $$
DECLARE
  item jsonb; person jsonb; terms jsonb; challenge uuid; claims jsonb;
  template_id uuid; employee uuid; assigned uuid; msg text; admitted timestamptz;
BEGIN
  IF p_operation IS DISTINCT FROM 'contracts.onboard' OR p_apply IS NULL OR (p_apply AND p_items IS NOT NULL)
    THEN RAISE invalid_parameter_value; END IF;
  -- Take the writer lock up front, then run the actual owner-only bridge to
  -- recheck membership, location, live account and trusted interactive action.
  PERFORM FROM public.sites WHERE id=p_site AND archived_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  PERFORM public.hr_mcp_dispatch(p_site,p_actor,p_instance,p_action,'contracts.list','[{}]',false);
  SELECT message,created_at INTO STRICT msg,admitted FROM public.instance_logs
    WHERE (site_id,user_id,instance_id,id)=(p_site,p_actor,p_instance,p_action);
  IF p_apply THEN
    DELETE FROM public.hr_mcp_previews d WHERE (site_id,actor_id,instance_id,operation)=(p_site,p_actor,p_instance,p_operation)
      AND d.preview_action<>p_action AND d.issued_at<=admitted AND d.issued_at>clock_timestamp()-interval '10 minutes'
      AND msg COLLATE "C"=format('Confirm HR contracts.onboard (1): %s',d.nonce)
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
  claims:=jsonb_build_object('sub',p_actor,'role','authenticated','is_anonymous',false);
  PERFORM set_config('request.jwt.claims',claims::text,true);
  PERFORM set_config('request.jwt.claim',claims::text,true);
  IF auth.uid() IS DISTINCT FROM p_actor OR public.current_user_site_role(p_site) IS DISTINCT FROM 'owner' THEN RAISE insufficient_privilege; END IF;
  IF public.attendance_hr_roster(p_site,jsonb_build_array(person),false) IS DISTINCT FROM '["new"]'::jsonb THEN RAISE serialization_failure; END IF;
  IF NOT p_apply THEN
    INSERT INTO public.hr_mcp_previews(instance_id,site_id,actor_id,preview_action,operation,items,nonce,issued_at)
      VALUES(p_instance,p_site,p_actor,p_action,p_operation,jsonb_build_array(item||jsonb_build_object('bound_template',template_id)),gen_random_uuid(),clock_timestamp())
      ON CONFLICT(instance_id) DO UPDATE SET site_id=excluded.site_id,actor_id=excluded.actor_id,preview_action=excluded.preview_action,
        operation=excluded.operation,items=excluded.items,nonce=excluded.nonce,issued_at=excluded.issued_at RETURNING nonce INTO challenge;
    RETURN jsonb_build_object('count',1,'confirmation_message',format('Confirm HR contracts.onboard (1): %s',challenge));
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
REVOKE ALL ON FUNCTION public.hr_mcp_onboard(uuid,uuid,uuid,uuid,text,jsonb,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.hr_mcp_onboard(uuid,uuid,uuid,uuid,text,jsonb,boolean) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;