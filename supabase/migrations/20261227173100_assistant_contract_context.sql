BEGIN;
SET LOCAL lock_timeout='5s';

-- Keep source reads under the delegated actor's RLS. No document, recipient
-- name, contact information or monetary amount belongs in the response.
CREATE FUNCTION public.assistant_contract_context(p_site uuid,p_instance uuid,p_action uuid,p_proof text,p_tool text,p_input jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE
  op text:=p_input->>'action'; skip integer:=coalesce((p_input->>'offset')::integer,0);
  query_text text:=coalesce(trim(p_input->>'search'),''); result jsonb; blocked jsonb;
BEGIN
  blocked:=public.read_workspace_screen_scope(p_site)->'blocked_screens';
  IF public.sales_contract_access(p_site) IS NOT TRUE OR jsonb_typeof(blocked) IS DISTINCT FROM 'array'
    OR blocked ?| ARRAY['aiWorkspace','robots'] OR sales_contract_private.live_turn(p_site,p_instance,p_action,p_proof) IS NOT TRUE
    THEN RAISE insufficient_privilege; END IF;
  IF jsonb_typeof(p_input) IS DISTINCT FROM 'object' OR octet_length(p_input::text)>1024 OR skip NOT BETWEEN 0 AND 10000
    OR (p_input?'offset' AND (jsonb_typeof(p_input->'offset')<>'number' OR p_input->>'offset' !~ '^[0-9]+$'))
    THEN RAISE invalid_parameter_value; END IF;

  IF p_tool='sales_contract_draft' AND op='templates' THEN
    IF blocked ? 'contractTemplates' THEN RAISE insufficient_privilege; END IF;
    IF p_input-ARRAY['action','search','offset']<>'{}' OR (p_input?'search' AND
      (jsonb_typeof(p_input->'search')<>'string' OR length(query_text) NOT BETWEEN 1 AND 120)) THEN RAISE invalid_parameter_value; END IF;
    WITH options AS (
      SELECT title,revision,count(*) OVER (PARTITION BY title)>1 ambiguous,
        row_number() OVER (ORDER BY title,id) n FROM public.sales_contract_library
      WHERE site_id=p_site AND status='approved' AND kind='template' AND strpos(lower(title),lower(query_text))>0
      ORDER BY title,id LIMIT 21 OFFSET skip
    ) SELECT jsonb_build_object('rows',coalesce(jsonb_agg(to_jsonb(o)-'n' ORDER BY n) FILTER (WHERE n<=skip+20),'[]'),
      'more',count(*)>20) INTO result FROM options o;
  ELSIF p_tool='sales_contracts' AND op='for_quote' THEN
    IF p_input-ARRAY['action','quotation_id','offset']<>'{}' OR (p_input->>'quotation_id')::uuid IS NULL THEN RAISE invalid_parameter_value; END IF;
    WITH refs AS (
      SELECT c.id,c.revision,c.status,c.renewal,true has_quote,false has_subscription,
        public.contract_progress(p_site,c.id,c.revision)->>'state' signing,row_number() OVER (ORDER BY c.id) n
      FROM public.sales_contracts c WHERE c.site_id=p_site AND c.quotation_id=(p_input->>'quotation_id')::uuid
      ORDER BY c.id LIMIT 21 OFFSET skip
    ) SELECT jsonb_build_object('rows',coalesce(jsonb_agg(to_jsonb(r)-'n' ORDER BY n) FILTER (WHERE n<=skip+20),'[]'),
      'more',count(*)>20) INTO result FROM refs r;
  ELSIF p_tool='sales_contract_review' AND op='prepare_send' THEN
    IF p_input-ARRAY['action','id','revision']<>'{}' OR jsonb_typeof(p_input->'revision') IS DISTINCT FROM 'number'
      OR p_input->>'revision' !~ '^[1-9][0-9]*$' THEN RAISE invalid_parameter_value; END IF;
    SELECT jsonb_build_object('id',c.id,'revision',c.revision,'status',c.status,
      'signing',public.contract_progress(p_site,c.id,c.revision)->>'state',
      'empty_body',c.body !~ '[^[:space:]]','unresolved',strpos(c.body,'{{')>0,
      'recipients',cardinality(c.recipients),'roles',jsonb_array_length(c.signing_layout),
      'invalid_recipient',EXISTS(SELECT FROM unnest(c.recipients) n WHERE n IS NULL OR n !~ '[^[:space:]]' OR length(trim(n))>120))
    INTO STRICT result FROM public.sales_contracts c WHERE c.site_id=p_site AND c.id=(p_input->>'id')::uuid
      AND c.revision=(p_input->>'revision')::integer;
  ELSE RAISE invalid_parameter_value; END IF;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.assistant_contract_context(uuid,uuid,uuid,text,text,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.assistant_contract_context(uuid,uuid,uuid,text,text,jsonb) TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;