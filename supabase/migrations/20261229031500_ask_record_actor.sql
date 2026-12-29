BEGIN;
SET LOCAL lock_timeout = '5s';

-- Linked Records only. Keep the authenticated actor of the trusted action as
-- the answer owner. A connector claim (including inherited ones) still needs
-- the original instance owner and direct-turn proof. No new grants or roles.
CREATE OR REPLACE FUNCTION ask_record_auth.visible(p_site uuid,p_instance uuid,p_ids uuid[]) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' SET row_security=on AS $$
DECLARE scope jsonb;
BEGIN
  IF current_user<>'authenticated' OR current_setting('role')<>'authenticated' OR auth.jwt()->'is_anonymous' IS DISTINCT FROM 'false'::jsonb
    OR NOT row_security_active('public.records') OR NOT row_security_active('public.remote_instances')
    OR NOT EXISTS (SELECT FROM public.remote_instances i WHERE (i.id,i.site_id)=(p_instance,p_site)
      AND i.is_archived IS FALSE) THEN RETURN false; END IF;
  scope:=public.read_workspace_screen_scope(p_site);
  RETURN (scope->>'actor_id'=auth.uid()::text AND scope->>'site_id'=p_site::text
    AND jsonb_typeof(scope->'blocked_screens')='array' AND (scope->>'role' IN ('owner','admin') OR
      (scope->>'role' IN ('collaborator','marketing') AND NOT (scope->'blocked_screens' ? 'records')))
    AND cardinality(p_ids) BETWEEN 1 AND 8 AND cardinality(p_ids)=(SELECT count(*) FROM public.records r
      WHERE r.site_id=p_site AND r.deleted_at IS NULL AND r.id=ANY(p_ids))) IS TRUE;
END $$;

-- The scope trigger alone can inspect the private claims. Pass the requirement
-- to the invoker trigger through a column the browser cannot supply.
ALTER TABLE ask_record_auth.answer_gate ADD COLUMN requires_owner boolean NOT NULL DEFAULT true;
CREATE OR REPLACE FUNCTION connector_result_private.scope_record_answer() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF current_setting('role')<>'authenticated' OR auth.jwt()->'is_anonymous' IS DISTINCT FROM 'false'::jsonb THEN RETURN NULL; END IF;
  SELECT a.site_id,a.instance_id,a.record_ids,cardinality(a.claims)>0 OR cardinality(a.record_ids)=0
    INTO NEW.site_id,NEW.instance_id,NEW.record_ids,NEW.requires_owner
    FROM connector_result_private.ask_answers a WHERE a.action_id=NEW.action_id AND a.owner_id=auth.uid()
    AND connector_result_private.ask_answer_current(a.action_id);
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION connector_result_private.authorize_record_answer() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' SET row_security=on AS $$
BEGIN
  IF current_user<>'authenticated' OR NOT row_security_active('public.remote_instances') OR NOT EXISTS (
    SELECT FROM public.remote_instances i WHERE (i.id,i.site_id)=(NEW.instance_id,NEW.site_id)
      AND i.is_archived IS FALSE AND (NEW.requires_owner IS FALSE OR i.user_id=auth.uid()))
    OR (cardinality(NEW.record_ids)>0 AND NOT ask_record_auth.visible(NEW.site_id,NEW.instance_id,NEW.record_ids))
    THEN RETURN NULL; END IF;
  RETURN NEW;
END $$;

-- Preserve the original lock order, admission, source union and latest-turn
-- fences. The privileged lock is not evidence of visibility: the next trigger
-- checks the same locked instance and every source under authenticated RLS.
ALTER TABLE connector_direct_rpc.ask_turn_gate ADD COLUMN requires_owner boolean NOT NULL DEFAULT true;
CREATE OR REPLACE FUNCTION connector_result_private.scope_ask_turn() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE act public.instance_logs; prior uuid; required uuid[];
BEGIN
  IF current_setting('role',true) IS DISTINCT FROM 'service_role' THEN RAISE insufficient_privilege; END IF;
  SELECT l.* INTO act FROM public.instance_logs l JOIN connector_result_private.direct_ask_submissions s ON s.action_id=l.id
    WHERE l.id=NEW.action_id AND l.log_type='user_action' AND l.trusted_user_action AND l.details->>'status'='running'
    AND l.details @> '{"assistant_recovery":{"version":1,"respawnCount":0,"inFlight":true,"inFlightKind":"turn","execution":{"catalogUserSession":true,"callerSource":"interactive","executionMode":"direct"}}}'::jsonb
    AND NOT ((l.details->'assistant_recovery') ?| ARRAY['lease_token','conversationOnly'])
    AND NOT ((l.details #> '{assistant_recovery,execution}') ? 'instanceNodeId')
    AND coalesce(l.details #> '{assistant_recovery,execution,expectedResultsAmount}','1'::jsonb)='1'::jsonb;
  IF NOT FOUND THEN
    IF NEW.answer IS NOT NULL OR NEW.requested_ids IS NOT NULL THEN RAISE insufficient_privilege; END IF;
    RETURN NULL;
  END IF;
  NEW.owner_id:=act.user_id; NEW.site_id:=act.site_id; NEW.instance_id:=act.instance_id;
  prior:=connector_result_private.ask_prior(act);
  required:=connector_result_private.ask_required_records(act,prior);
  IF cardinality(required)>8 OR array_position(required,NULL) IS NOT NULL THEN RAISE invalid_parameter_value; END IF;
  IF NEW.requested_ids IS NOT NULL THEN
    IF cardinality(required)=0 OR cardinality(NEW.requested_ids)<>cardinality(required) OR NOT (NEW.requested_ids @> required)
      THEN RAISE insufficient_privilege; END IF;
  ELSIF NEW.answer IS NOT NULL AND cardinality(required)>0 THEN RAISE insufficient_privilege;
  END IF;
  NEW.record_ids:=required;
  IF NEW.answer IS NOT NULL AND NEW.source_id IS DISTINCT FROM prior THEN RAISE insufficient_privilege; END IF;
  NEW.source_id:=prior;
  IF prior IS NULL AND NEW.answer IS NULL AND NEW.requested_ids IS NULL THEN RETURN NULL; END IF;
  NEW.requires_owner:=cardinality(required)=0 OR coalesce(cardinality(NEW.claim_ids),0)>0 OR EXISTS (
    SELECT FROM connector_result_private.ask_answers a WHERE a.action_id=prior AND cardinality(a.claims)>0);
  PERFORM FROM public.remote_instances i WHERE (i.id,i.site_id)=(act.instance_id,act.site_id)
    AND i.is_archived IS FALSE AND (NEW.requires_owner IS FALSE OR i.user_id=act.user_id) FOR SHARE;
  IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  IF cardinality(required)>0 THEN
    IF act.details->>'prompt_source' IS DISTINCT FROM 'assistant_route' OR
      current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted') OR
      (act.details->>'ask_request_sha256' COLLATE "C" ~ '^[a-f0-9]{64}$') IS NOT TRUE THEN RAISE insufficient_privilege; END IF;
    PERFORM FROM connector_result_private.record_turn_heads h WHERE (h.instance_id,h.action_id)=(act.instance_id,act.id) FOR SHARE;
    IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
    IF EXISTS (SELECT FROM public.instance_logs l WHERE l.instance_id=act.instance_id AND l.log_type='user_action'
      AND l.trusted_user_action AND (l.created_at,l.id)>(act.created_at,act.id)) THEN RAISE insufficient_privilege; END IF;
  END IF;
  IF NEW.requires_owner THEN
    PERFORM FROM connector_result_private.direct_turn_heads h WHERE (h.action_id,h.instance_id,h.site_id)=(act.id,act.instance_id,act.site_id) FOR SHARE;
    IF NOT FOUND THEN
      IF NEW.answer IS NOT NULL OR NEW.requested_ids IS NOT NULL THEN RAISE insufficient_privilege; END IF;
      PERFORM set_config('connector_direct.turn_context','{"unavailable":true}',true);
      RETURN NULL;
    END IF;
  END IF;
  PERFORM FROM public.instance_logs l WHERE l.id=act.id AND (l.details,l.site_id,l.user_id,l.instance_id,l.trusted_user_action,l.log_type,l.created_at)
    =(act.details,act.site_id,act.user_id,act.instance_id,true,'user_action',act.created_at) FOR UPDATE;
  IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  RETURN NEW;
END $$;

-- Install the new invoker under its own name: the old restricted trigger's
-- EXECUTE privilege must not be reopened while validating SET ROLE.
CREATE FUNCTION connector_result_private.authorize_actor_ask_turn() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' SET role = authenticated SET row_security = on AS $$
DECLARE claims text:=jsonb_build_object('sub',NEW.owner_id,'role','authenticated','is_anonymous',false)::text;
  names text[]:=ARRAY['request.jwt.claims','request.jwt.claim','request.jwt.claim.sub','request.jwt.claim.role','request.headers','request.cookies'];
  replacements text[]:=ARRAY[claims,claims,NEW.owner_id::text,'authenticated','{}','{}']; saved text[]:=ARRAY[]::text[]; i integer;
BEGIN
  FOR i IN 1..cardinality(names) LOOP
    saved:=array_append(saved,coalesce(current_setting(names[i],true),''));
    PERFORM set_config(names[i],replacements[i],true);
  END LOOP;
  IF current_user<>'authenticated' OR current_setting('role')<>'authenticated' OR NOT row_security_active('public.remote_instances')
    OR auth.role() IS DISTINCT FROM 'authenticated' OR auth.uid() IS DISTINCT FROM NEW.owner_id OR auth.jwt()::jsonb IS DISTINCT FROM claims::jsonb
    OR NOT EXISTS (SELECT FROM public.remote_instances i WHERE (i.id,i.site_id)=(NEW.instance_id,NEW.site_id)
      AND i.is_archived IS FALSE AND (NEW.requires_owner IS FALSE OR i.user_id=auth.uid())) THEN
    RAISE insufficient_privilege;
  END IF;
  IF cardinality(NEW.record_ids)>0 THEN
    IF NOT ask_record_auth.visible(NEW.site_id,NEW.instance_id,NEW.record_ids) THEN RAISE insufficient_privilege; END IF;
    IF NEW.requested_ids IS NOT NULL AND NEW.answer IS NULL THEN
      SELECT jsonb_agg(to_jsonb(projected) ORDER BY projected.id) INTO NEW.record_rows FROM (
        SELECT r.id,r.title,r.description,r.data,r.updated_at FROM public.records r WHERE r.site_id=NEW.site_id
          AND r.deleted_at IS NULL AND r.id=ANY(NEW.record_ids)
          AND coalesce(octet_length(r.data::text),0)+coalesce(octet_length(r.title),0)::bigint+coalesce(octet_length(r.description),0)<=131072
      ) projected;
      IF jsonb_array_length(NEW.record_rows) IS DISTINCT FROM cardinality(NEW.record_ids) OR octet_length(NEW.record_rows::text)>131072
        THEN RAISE invalid_parameter_value; END IF;
    END IF;
  END IF;
  FOR i IN 1..cardinality(names) LOOP PERFORM set_config(names[i],saved[i],true); END LOOP;
  RETURN NEW;
END $$;
DROP TRIGGER b_authorize ON connector_direct_rpc.ask_turn_gate;
CREATE TRIGGER b_authorize BEFORE INSERT ON connector_direct_rpc.ask_turn_gate FOR EACH ROW
  EXECUTE FUNCTION connector_result_private.authorize_actor_ask_turn();
REVOKE ALL ON FUNCTION connector_result_private.authorize_actor_ask_turn()
  FROM PUBLIC,anon,authenticated,service_role,connector_result_reader;
DROP FUNCTION connector_result_private.authorize_ask_turn();
NOTIFY pgrst, 'reload schema';
COMMIT;