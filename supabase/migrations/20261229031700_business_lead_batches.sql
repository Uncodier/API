BEGIN;
SET LOCAL lock_timeout='5s';

-- Chat actions and scheduled occurrences share one mutation/receipt engine.
-- No synthetic chat turn. A session is stable across worker lease exchanges.
ALTER TABLE public.assistant_lead_bulk_previews
  ADD COLUMN requirement_id uuid, ADD COLUMN execution_generation integer,
  ADD CONSTRAINT lead_preview_authority CHECK ((requirement_id IS NULL)=(execution_generation IS NULL));

CREATE SCHEMA assistant_business_private;
REVOKE ALL ON SCHEMA assistant_business_private FROM PUBLIC,anon,authenticated;
GRANT USAGE ON SCHEMA assistant_business_private TO service_role;

CREATE FUNCTION assistant_business_private.lead_batch(
  s uuid,u uuid,i uuid,source uuid,op text,body jsonb,preview uuid,expected integer,
  objective uuid,epoch integer,worker text,lease text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET timezone='UTC' SET lock_timeout='5s' AS $$
DECLARE
  denied constant jsonb:='{"success":false,"code":"access_denied"}';
  invalid constant jsonb:='{"success":false,"code":"invalid_preview"}';
  current_action public.instance_logs%ROWTYPE;
  receipt public.assistant_lead_bulk_previews%ROWTYPE;
  assigned_only boolean; recipient uuid; selection jsonb; n integer; digest bytea; conflicts integer[];
  routed jsonb; pending_args jsonb;
  ids uuid[]:='{}'; found_ids uuid[]:='{}'; missing uuid[]:='{}'; affected uuid[];
  revisions jsonb:='[]'; items jsonb:='[]'; replayed boolean:=false;
  approved boolean:=body->'approved'='true'::jsonb;
BEGIN
  IF op IS NULL OR op NOT IN ('create','assign_to_me','assign_to_member','change_status','delete')
     OR jsonb_typeof(body) IS DISTINCT FROM 'object' THEN RAISE invalid_parameter_value; END IF;
  IF objective IS NOT NULL THEN
    IF op='delete' OR body ? 'approved' OR epoch IS NULL OR worker IS NULL OR lease IS NULL THEN RETURN denied; END IF;
    -- The outer RPC locked this exact active runner in this transaction. Recheck
    -- the session lease and pending tool at the privileged mutation boundary.
    SELECT (h.snapshot#>>'{pending,call,arguments}')::jsonb INTO routed
      FROM public.requirements r JOIN public.harness_requirement_runs m ON m.requirement_id=r.id
      JOIN public.harness_sessions h ON h.id=m.session_id
      WHERE (r.id,r.site_id,r.user_id,r.cron_lock_run_id)=(objective,s,u,worker)
        AND r.metadata->>'runner_instance_id'=i::text AND r.metadata->>'requirement_execution_generation'=epoch::text
        AND r.cron_lock_active AND r.cron_lock_expires_at>clock_timestamp() AND r.status IN ('backlog','in-progress')
        AND (m.site_id,m.session_id,m.generation)=(s,source,epoch)
        AND (h.site_id,h.user_id,h.lease_owner)=(s,u,lease) AND h.lease_expires_at>clock_timestamp()
        AND h.snapshot#>>'{request,requirementId}'=objective::text AND h.snapshot->>'status'='running'
        AND h.snapshot#>>'{pending,call,name}'='tools'
      FOR UPDATE OF r,m,h;
    IF NOT FOUND OR (routed @> '{"action":"call","name":"leads_bulk_operations"}') IS NOT TRUE
      OR routed ? 'connector_id' OR routed->>'tool_origin'='provider' THEN RETURN denied; END IF;
    pending_args:=(routed->>'args')::jsonb;
    IF pending_args->>'action' IS DISTINCT FROM op OR pending_args ? 'approved'
      OR (pending_args->>'preview_id')::uuid IS DISTINCT FROM preview
      OR (pending_args->>'expected_count')::integer IS DISTINCT FROM expected
      OR coalesce(pending_args->'dry_run','true'::jsonb) IS DISTINCT FROM to_jsonb(preview IS NULL)
    THEN RETURN denied; END IF;
  ELSE
    IF epoch IS NOT NULL OR worker IS NOT NULL OR lease IS NOT NULL THEN RETURN denied; END IF;
    SELECT * INTO current_action FROM public.instance_logs WHERE (id,site_id,user_id,instance_id)=(source,s,u,i)
      AND log_type='user_action' AND trusted_user_action AND details->>'status'='running'
      AND details->'lead_bulk_user_session'='true'::jsonb FOR SHARE;
    IF NOT FOUND THEN RETURN denied; END IF;
  END IF;
  body:=body-'approved';
  IF op='assign_to_member' THEN
    IF jsonb_typeof(body->'assignee_id') IS DISTINCT FROM 'string' THEN RAISE invalid_parameter_value; END IF;
    recipient:=(body->>'assignee_id')::uuid;
    body:=jsonb_set(body,'{assignee_id}',to_jsonb(recipient));
  ELSIF body ? 'assignee_id' THEN RAISE invalid_parameter_value; END IF;
  -- Same membership, screen, location, admin and assignment restrictions as
  -- the existing durable jobs. NULL is denied, false means unrestricted rows.
  assigned_only:=public.assistant_lead_job_scope(s,u,i,op,recipient);
  IF assigned_only IS NULL THEN RETURN denied; END IF;
  selection:=body->(CASE WHEN op='create' THEN 'leads' ELSE 'lead_ids' END);
  IF jsonb_typeof(selection) IS DISTINCT FROM 'array' THEN RAISE invalid_parameter_value; END IF;
  n:=jsonb_array_length(selection);
  IF n NOT BETWEEN 1 AND 50 OR (op='change_status' AND coalesce(body->>'status','') NOT IN
    ('new','contacted','qualified','converted','lost','cold','not_qualified')) THEN RAISE invalid_parameter_value; END IF;
  IF op<>'create' THEN
    SELECT array_agg(value::uuid ORDER BY value::uuid) INTO ids FROM jsonb_array_elements_text(selection);
    IF (SELECT count(DISTINCT id) FROM unnest(ids) AS wanted(id))<>n THEN RAISE invalid_parameter_value; END IF;
    body:=jsonb_set(body,'{lead_ids}',to_jsonb(ids));
  END IF;
  digest:=sha256(convert_to(body::text,'UTF8'));
  IF preview IS NOT NULL THEN
    SELECT * INTO receipt FROM public.assistant_lead_bulk_previews p WHERE (p.id,p.site_id,p.user_id,p.instance_id)=(preview,s,u,i)
      AND p.requirement_id IS NOT DISTINCT FROM objective AND (objective IS NULL OR p.action_id=source) FOR UPDATE;
    IF NOT FOUND OR receipt.operation<>op OR receipt.request_hash<>digest OR expected IS DISTINCT FROM receipt.matched_count
      OR n<>receipt.matched_count THEN RETURN invalid; END IF;
    IF receipt.affected_lead_ids IS NOT NULL THEN
      replayed:=true; affected:=receipt.affected_lead_ids;
    ELSIF receipt.execution_generation IS DISTINCT FROM epoch OR receipt.created_at+interval '30 minutes'<=clock_timestamp() THEN
      RETURN invalid;
    ELSIF op='delete' AND (current_action.id=receipt.action_id OR current_action.created_at<receipt.created_at OR approved IS NOT TRUE
      OR NOT assistant_review_private.next_turn(s,u,i,receipt.action_id,source)) THEN
      RETURN '{"success":false,"code":"confirmation_required"}';
    END IF;
  END IF;
  IF NOT replayed AND recipient IS NOT NULL AND public.site_user_has_effective_access(s,recipient) IS NOT TRUE THEN
    RETURN '{"success":false,"code":"invalid_assignee"}';
  END IF;
  IF NOT replayed AND op<>'create' THEN
    SELECT coalesce(array_agg(l.id ORDER BY l.id),'{}'),
      coalesce(jsonb_agg(jsonb_build_object('id',l.id,'name',l.name,'status',l.status) ORDER BY l.id),'[]'),
      coalesce(jsonb_agg(jsonb_build_array(l.id,encode(sha256(convert_to(to_jsonb(l)::text,'UTF8')),'hex')) ORDER BY l.id),'[]')
      INTO found_ids,items,revisions FROM (
        SELECT l.*,l.xmin::text AS row_version FROM public.leads l WHERE l.site_id=s AND l.id=ANY(ids)
          AND (NOT assigned_only OR l.user_id=u OR l.assignee_id=u) ORDER BY l.id FOR UPDATE
      ) l;
    missing:=ARRAY(SELECT id FROM unnest(ids) AS wanted(id) WHERE NOT id=ANY(found_ids));
    IF preview IS NOT NULL AND (cardinality(missing)<>0 OR revisions<>receipt.revisions) THEN
      RETURN '{"success":false,"code":"selection_changed"}';
    END IF;
  END IF;
  IF preview IS NULL THEN
    IF op='create' THEN
      SELECT jsonb_agg(jsonb_build_object('name',draft->>'name','status',draft->>'status') ORDER BY ord)
        INTO items FROM jsonb_array_elements(selection) WITH ORDINALITY AS drafts(draft,ord);
      INSERT INTO public.assistant_lead_bulk_previews(site_id,user_id,instance_id,action_id,operation,request_hash,matched_count,revisions,requirement_id,execution_generation)
        VALUES(s,u,i,source,op,digest,n,revisions,objective,epoch)
        ON CONFLICT (site_id,user_id,instance_id,action_id,request_hash) WHERE operation='create' DO NOTHING RETURNING * INTO receipt;
      IF NOT FOUND THEN
        SELECT * INTO receipt FROM public.assistant_lead_bulk_previews p WHERE
          (p.site_id,p.user_id,p.instance_id,p.action_id,p.request_hash,p.operation)=(s,u,i,source,digest,'create')
          AND p.requirement_id IS NOT DISTINCT FROM objective FOR UPDATE;
        IF NOT FOUND THEN RETURN invalid; END IF;
        -- Renew only an unused delegated preview, never mint a second create
        -- receipt when an acknowledged write already exists for this occurrence.
        IF objective IS NOT NULL AND receipt.affected_lead_ids IS NULL AND
          (receipt.execution_generation<>epoch OR receipt.created_at+interval '30 minutes'<=clock_timestamp()) THEN
          UPDATE public.assistant_lead_bulk_previews SET id=gen_random_uuid(),created_at=clock_timestamp(),execution_generation=epoch
            WHERE id=receipt.id RETURNING * INTO receipt;
        END IF;
      END IF;
    ELSIF cardinality(missing)=0 THEN
      INSERT INTO public.assistant_lead_bulk_previews(site_id,user_id,instance_id,action_id,operation,request_hash,matched_count,revisions,requirement_id,execution_generation)
        VALUES(s,u,i,source,op,digest,n,revisions,objective,epoch) RETURNING * INTO receipt;
    END IF;
    RETURN jsonb_build_object('success',true,'action',op,'dry_run',true,'requested_count',n,
      'matched_count',n-cardinality(missing),'missing_lead_ids',missing,'affected_count',0,
      CASE WHEN op='create' THEN 'drafts' ELSE 'leads' END,items)
      || CASE WHEN receipt.id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('preview_id',receipt.id,'expires_at',receipt.created_at+interval '30 minutes') END
      || CASE WHEN op='delete' AND receipt.id IS NOT NULL THEN '{"requires_confirmation":true}'::jsonb ELSE '{}'::jsonb END
      || CASE WHEN recipient IS NOT NULL THEN jsonb_build_object('assignee_id',recipient) ELSE '{}'::jsonb END;
  END IF;
  IF NOT replayed THEN
    IF op='create' THEN
      IF objective IS NOT NULL THEN
        -- Serialize delegated imports for this site. A receipt replay was
        -- handled above. Never expose matches outside the current row scope.
        PERFORM pg_advisory_xact_lock(hashtextextended('objective-leads:'||s::text,0));
        WITH drafts AS (
          SELECT ord::integer AS pos, nullif(lower(btrim(d->>'email')),'') AS email,
            nullif(regexp_replace(d->>'phone','[^0-9]','','g'),'') AS phone
          FROM jsonb_array_elements(selection) WITH ORDINALITY AS input(d,ord)
        ), collisions AS (
          SELECT d.pos FROM drafts d JOIN drafts other ON d.pos<>other.pos AND (d.email=other.email OR d.phone=other.phone)
          UNION
          SELECT d.pos FROM drafts d JOIN public.leads l ON l.site_id=s AND (NOT assigned_only OR l.user_id=u OR l.assignee_id=u)
            AND lower(btrim(l.email))=d.email
          UNION
          SELECT d.pos FROM drafts d JOIN public.leads l ON l.site_id=s AND (NOT assigned_only OR l.user_id=u OR l.assignee_id=u)
            AND regexp_replace(l.phone,'[^0-9]','','g')=d.phone
        ) SELECT array_agg(pos ORDER BY pos) INTO conflicts FROM collisions;
        IF conflicts IS NOT NULL THEN
          RETURN jsonb_build_object('success',false,'code','contact_conflict','rows',conflicts);
        END IF;
      END IF;
      WITH changed AS (
        INSERT INTO public.leads(site_id,user_id,name,email,phone,company,"position",notes,origin,status)
        SELECT s,u,d.name,d.email,d.phone,CASE WHEN d.company IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('name',d.company) END,
          d."position",d.notes,d.origin,d.status FROM jsonb_to_recordset(selection) AS d(name text,email text,phone text,company text,"position" text,notes text,origin text,status text)
        RETURNING id
      ) SELECT array_agg(id ORDER BY id) INTO affected FROM changed;
    ELSIF op='delete' THEN
      WITH changed AS (DELETE FROM public.leads WHERE site_id=s AND id=ANY(found_ids) RETURNING id)
        SELECT array_agg(id ORDER BY id) INTO affected FROM changed;
    ELSE
      WITH changed AS (
        UPDATE public.leads SET status=CASE WHEN op='change_status' THEN body->>'status' ELSE status END,
          assignee_id=CASE op WHEN 'assign_to_me' THEN u WHEN 'assign_to_member' THEN recipient ELSE assignee_id END,
          updated_at=clock_timestamp() WHERE site_id=s AND id=ANY(found_ids) RETURNING id
      ) SELECT array_agg(id ORDER BY id) INTO affected FROM changed;
    END IF;
    IF cardinality(affected) IS DISTINCT FROM n THEN RAISE check_violation; END IF;
    UPDATE public.assistant_lead_bulk_previews SET affected_lead_ids=affected WHERE id=preview;
  END IF;
  RETURN jsonb_build_object('success',true,'action',op,'dry_run',false,'preview_id',preview,
    'affected_count',cardinality(affected),'affected_lead_ids',affected,'replayed',replayed)
    || CASE WHEN recipient IS NOT NULL THEN jsonb_build_object('assignee_id',recipient) ELSE '{}'::jsonb END;
END $$;
REVOKE ALL ON FUNCTION assistant_business_private.lead_batch(uuid,uuid,uuid,uuid,text,jsonb,uuid,integer,uuid,integer,text,text)
  FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.assistant_leads_bulk(
  p_site_id uuid,p_user_id uuid,p_instance_id uuid,p_action_id uuid,
  p_operation text,p_payload jsonb,p_preview_id uuid,p_expected_count integer
) RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path='' SET lock_timeout='5s' AS $$
  SELECT assistant_business_private.lead_batch($1,$2,$3,$4,$5,$6,$7,$8,NULL,NULL,NULL,NULL);
$$;

-- The existing runner assertion must run as the invoker (including its RLS
-- authorization step). The second trigger alone has access to the writer.
-- Like the private Ask gates, no row or payload is ever stored in this table.
CREATE TABLE assistant_business_private.dispatch (
  site uuid, actor uuid, instance uuid, objective uuid, session_id uuid, worker text,
  epoch integer, lease text, operation text, payload jsonb, preview uuid, expected integer, CHECK(false)
);
ALTER TABLE assistant_business_private.dispatch ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON assistant_business_private.dispatch FROM PUBLIC,anon,authenticated,service_role;
GRANT INSERT ON assistant_business_private.dispatch TO service_role;
CREATE FUNCTION assistant_business_private.check_runner() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE access_state text;
BEGIN
  IF current_user<>'service_role' OR NEW.objective IS NULL OR NEW.operation NOT IN
    ('create','assign_to_me','assign_to_member','change_status') OR NEW.payload ? 'approved' THEN RAISE insufficient_privilege; END IF;
  access_state:=public.assert_requirement_runner_actor(NEW.objective,NEW.worker,NEW.epoch,NEW.session_id,
    NEW.site,NEW.actor,NEW.instance)->>'state';
  IF access_state IS NULL OR access_state NOT IN ('owner','shared') THEN RAISE insufficient_privilege; END IF;
  RETURN NEW;
END $$;
CREATE FUNCTION assistant_business_private.apply_batch() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE result jsonb;
BEGIN
  result:=assistant_business_private.lead_batch(NEW.site,NEW.actor,NEW.instance,NEW.session_id,NEW.operation,
    NEW.payload,NEW.preview,NEW.expected,NEW.objective,NEW.epoch,NEW.worker,NEW.lease);
  PERFORM set_config('assistant_business.receipt',result::text,true);
  RETURN NULL;
END $$;
CREATE TRIGGER a_check BEFORE INSERT ON assistant_business_private.dispatch FOR EACH ROW
  EXECUTE FUNCTION assistant_business_private.check_runner();
CREATE TRIGGER b_apply BEFORE INSERT ON assistant_business_private.dispatch FOR EACH ROW
  EXECUTE FUNCTION assistant_business_private.apply_batch();
REVOKE ALL ON FUNCTION assistant_business_private.check_runner(),assistant_business_private.apply_batch()
  FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.requirement_leads_bulk(p_site_id uuid,p_user_id uuid,p_instance_id uuid,
  p_requirement_id uuid,p_session_id uuid,p_run_id text,p_generation integer,p_lease text,
  p_operation text,p_payload jsonb,p_preview_id uuid,p_expected_count integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' SET lock_timeout='5s' AS $$
DECLARE previous text:=current_setting('assistant_business.receipt',true); result jsonb;
BEGIN
  IF current_user<>'service_role' OR current_setting('role',true) IS DISTINCT FROM 'service_role' THEN RAISE insufficient_privilege; END IF;
  PERFORM set_config('assistant_business.receipt','',true);
  INSERT INTO assistant_business_private.dispatch VALUES(p_site_id,p_user_id,p_instance_id,p_requirement_id,p_session_id,
    p_run_id,p_generation,p_lease,p_operation,p_payload,p_preview_id,p_expected_count);
  result:=current_setting('assistant_business.receipt')::jsonb;
  PERFORM set_config('assistant_business.receipt',coalesce(previous,''),true);
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.requirement_leads_bulk(uuid,uuid,uuid,uuid,uuid,text,integer,text,text,jsonb,uuid,integer)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.requirement_leads_bulk(uuid,uuid,uuid,uuid,uuid,text,integer,text,text,jsonb,uuid,integer) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;