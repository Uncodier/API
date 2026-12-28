BEGIN;
SET LOCAL lock_timeout='5s';

-- Requires the web Recruitment, Contracts, template/clauses and live Ask migrations.
-- Only public vacancy copy or commercial source references are staged here.
CREATE UNLOGGED TABLE sales_contract_private.assistant_drafts (
  instance uuid PRIMARY KEY REFERENCES public.remote_instances(id) ON DELETE CASCADE,
  site uuid NOT NULL, actor uuid NOT NULL, action_id uuid NOT NULL, tool text NOT NULL,
  payload jsonb NOT NULL, nonce uuid NOT NULL DEFAULT gen_random_uuid(), issued timestamptz NOT NULL
);
ALTER TABLE sales_contract_private.assistant_drafts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON sales_contract_private.assistant_drafts FROM PUBLIC,anon,authenticated,service_role;
CREATE INDEX assistant_draft_age ON sales_contract_private.assistant_drafts(issued);
SELECT cron.schedule('assistant-draft-expiry','*/5 * * * *',
  'DELETE FROM sales_contract_private.assistant_drafts WHERE issued <= now() - interval ''10 minutes''');

-- This private helper only owns the live confirmation and the Jobs handoff.
-- Commercial source resolution and insertion stay SECURITY INVOKER under RLS.
CREATE FUNCTION sales_contract_private.confirm_assistant_draft(s uuid,i uuid,a uuid,proof text,t text,d jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='3s' AS $$
DECLARE
  admitted timestamptz; msg text; blocked jsonb; challenge uuid; branch_id uuid; k text;
  applying boolean := d = '{"action":"create_draft","apply":true}'::jsonb;
BEGIN
  IF t IS NULL OR t NOT IN ('hr_jobs','sales_contract_draft') OR jsonb_typeof(d) IS DISTINCT FROM 'object'
    OR d->>'action' IS DISTINCT FROM 'create_draft' OR octet_length(d::text)>24000 THEN RAISE invalid_parameter_value; END IF;
  IF sales_contract_private.live_turn(s,i,a,proof) IS NOT TRUE THEN RAISE insufficient_privilege; END IF;
  PERFORM FROM public.sites WHERE id=s AND archived_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  PERFORM FROM public.remote_instances WHERE (id,site_id,user_id)=(i,s,auth.uid()) AND NOT is_archived FOR SHARE;
  IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  SELECT created_at INTO STRICT admitted FROM public.instance_logs WHERE (id,instance_id,site_id,user_id)=(a,i,s,auth.uid());
  PERFORM screen_turn_private.require_native_head(i,a,admitted,true);
  SELECT message INTO STRICT msg FROM public.instance_logs WHERE (id,instance_id,site_id,user_id,created_at)=(a,i,s,auth.uid(),admitted) FOR SHARE;
  IF sales_contract_private.live_turn(s,i,a,proof) IS NOT TRUE OR public.site_user_has_effective_access(s,auth.uid()) IS NOT TRUE
    THEN RAISE insufficient_privilege; END IF;
  blocked:=public.read_workspace_screen_scope(s)->'blocked_screens';
  IF jsonb_typeof(blocked) IS DISTINCT FROM 'array' OR (blocked ?| ARRAY['robots','aiWorkspace']) IS DISTINCT FROM false THEN RAISE insufficient_privilege; END IF;
  IF t='hr_jobs' THEN
    PERFORM recruitment_private.authorize(s);
    IF blocked ?| ARRAY['recruitment','hrJobs'] OR public.current_user_has_site_location_restrictions(s) IS NOT FALSE
      THEN RAISE insufficient_privilege; END IF;
  ELSIF public.sales_contract_access(s) IS NOT TRUE OR public.user_can(s,'insert') IS NOT TRUE OR blocked ? 'contractTemplates'
    THEN RAISE insufficient_privilege;
  END IF;
  IF applying THEN
    DELETE FROM sales_contract_private.assistant_drafts x WHERE x.instance=i AND x.actor=auth.uid() AND x.site=s
      AND x.tool=t AND x.action_id<>a AND x.issued<=admitted AND x.issued>clock_timestamp()-interval '10 minutes'
      AND msg COLLATE "C"=format('Confirm draft %s: %s',t,x.nonce) RETURNING x.payload INTO d;
    IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  END IF;
  IF t='hr_jobs' THEN
    IF NOT applying THEN
      IF d-ARRAY['action','slug','title','description','location','branch','department','capacity']<>'{}'
        OR d->>'slug' !~ '^[a-z0-9][a-z0-9-]{1,62}$' OR d->>'slug' IN ('apply','talent','privacy')
        OR jsonb_typeof(d->'capacity') IS DISTINCT FROM 'number' OR (d->>'capacity')::int NOT BETWEEN 1 AND 500
        THEN RAISE invalid_parameter_value; END IF;
      FOREACH k IN ARRAY ARRAY['slug','title','description','location','branch','department'] LOOP
        IF jsonb_typeof(d->k) IS DISTINCT FROM 'string' OR length(trim(d->>k)) NOT BETWEEN 1 AND (CASE WHEN k='description' THEN 4000 ELSE 120 END)
          THEN RAISE invalid_parameter_value; END IF;
      END LOOP;
      SELECT id INTO STRICT branch_id FROM public.locations WHERE site_id=s AND is_active AND name=d->>'branch';
      IF EXISTS(SELECT FROM recruitment_private.openings WHERE site_id=s AND slug=d->>'slug') THEN RAISE invalid_parameter_value; END IF;
      d:=d||jsonb_build_object('branch_id',branch_id);
    ELSE
      SELECT id INTO STRICT branch_id FROM public.locations WHERE site_id=s AND is_active AND name=d->>'branch' FOR SHARE;
      IF branch_id IS DISTINCT FROM (d->>'branch_id')::uuid THEN RAISE serialization_failure; END IF;
      PERFORM public.recruitment_change(s,(d-'branch_id')||jsonb_build_object('action','job','internal',false,'branch',branch_id));
      RETURN jsonb_build_object('saved',true);
    END IF;
  ELSE
    IF d-ARRAY['action','quotation_id','template','template_id','revision','snapshot']<>'{}'
      OR jsonb_typeof(d->'template') IS DISTINCT FROM 'string' OR length(trim(d->>'template')) NOT BETWEEN 1 AND 120
      OR (d->>'template_id')::uuid IS NULL OR (d->>'quotation_id')::uuid IS NULL OR (d->>'revision')::int IS NULL
      OR (d->>'snapshot' ~ '^[0-9a-f]{64}$') IS NOT TRUE THEN RAISE invalid_parameter_value; END IF;
    IF applying THEN RETURN d; END IF;
  END IF;
  INSERT INTO sales_contract_private.assistant_drafts(instance,site,actor,action_id,tool,payload,issued)
    VALUES(i,s,auth.uid(),a,t,d,clock_timestamp()) ON CONFLICT(instance) DO UPDATE SET site=s,actor=auth.uid(),
    action_id=a,tool=t,payload=d,issued=clock_timestamp(),nonce=excluded.nonce RETURNING nonce INTO challenge;
  RETURN jsonb_build_object('nonce',challenge);
END $$;
REVOKE ALL ON FUNCTION sales_contract_private.confirm_assistant_draft(uuid,uuid,uuid,text,text,jsonb) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION sales_contract_private.confirm_assistant_draft(uuid,uuid,uuid,text,text,jsonb) TO authenticated;

CREATE FUNCTION public.assistant_create_draft(p_site uuid,p_instance uuid,p_action uuid,p_proof text,p_tool text,p_input jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' SET lock_timeout='3s' AS $$
DECLARE
  d jsonb:=p_input; result jsonb; template_id uuid; rev int; snapshot text;
  applying boolean:=d='{"action":"create_draft","apply":true}'::jsonb;
BEGIN
  IF p_tool='sales_contract_draft' AND NOT applying THEN
    IF d-ARRAY['action','quotation_id','template']<>'{}' OR public.sales_contract_access(p_site) IS NOT TRUE
      OR sales_contract_private.live_turn(p_site,p_instance,p_action,p_proof) IS NOT TRUE THEN RAISE insufficient_privilege; END IF;
    SELECT id,revision INTO STRICT template_id,rev FROM public.sales_contract_library
      WHERE site_id=p_site AND title=d->>'template' AND kind='template' AND status='approved';
    snapshot:=public.sales_contract_author_quote(p_site,(d->>'quotation_id')::uuid)->>'snapshot';
    d:=d||jsonb_build_object('template_id',template_id,'revision',rev,'snapshot',snapshot);
  END IF;
  d:=sales_contract_private.confirm_assistant_draft(p_site,p_instance,p_action,p_proof,p_tool,d);
  IF NOT applying OR p_tool='hr_jobs' THEN RETURN d; END IF;
  -- Pin the exact quote and template in the insertion statement. Include all
  -- clauses in order, as in the editor. Recipients are always chosen privately.
  INSERT INTO public.sales_contracts(site_id,title,body,status,lead_id,deal_id,quotation_id,paper_size,signing_layout)
    SELECT p_site,l.title,concat_ws(E'\n\n',l.body,(
      SELECT string_agg(coalesce(x->>'custom',x->>'body'),E'\n\n' ORDER BY n)
        FROM jsonb_array_elements(l.clauses) WITH ORDINALITY AS links(x,n))),
      'draft',q.lead_id,q.deal_id,q.id,l.paper_size,l.signing_layout
    FROM public.sales_contract_library l JOIN public.quotations q ON q.site_id=l.site_id
    WHERE l.site_id=p_site AND l.id=(d->>'template_id')::uuid AND l.revision=(d->>'revision')::int
      AND l.kind='template' AND l.status='approved' AND l.title=d->>'template'
      AND q.id=(d->>'quotation_id')::uuid AND q.lead_id IS NOT NULL
      AND public.sales_contract_author_quote(p_site,q.id)->>'snapshot'=d->>'snapshot'
    RETURNING jsonb_build_object('id',id,'revision',revision) INTO STRICT result;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.assistant_create_draft(uuid,uuid,uuid,text,text,jsonb) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.assistant_create_draft(uuid,uuid,uuid,text,text,jsonb) TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;