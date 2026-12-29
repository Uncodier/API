BEGIN;
SET LOCAL lock_timeout='5s';
-- One pending selection per conversation. The invoker performs the actual
-- trash RPCs under its original authenticated role and RLS, atomically.
CREATE TABLE assistant_review_private.trash (
  instance uuid PRIMARY KEY REFERENCES public.remote_instances(id) ON DELETE CASCADE,
  site uuid NOT NULL, actor uuid NOT NULL, action_id uuid NOT NULL,
  targets uuid[] NOT NULL, issued timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON assistant_review_private.trash FROM PUBLIC,anon,authenticated,service_role;
CREATE INDEX assistant_trash_expiry ON assistant_review_private.trash(issued);
SELECT cron.schedule('assistant-trash-expiry','*/5 * * * *',
  'DELETE FROM assistant_review_private.trash WHERE issued <= now() - interval ''10 minutes''');
CREATE FUNCTION sales_contract_private.review_record_trash(s uuid,i uuid,a uuid,proof text,ids uuid[],applying boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE u uuid:=auth.uid(); admitted timestamptz;
BEGIN
  IF applying IS NULL OR cardinality(ids) NOT BETWEEN 1 AND 25 OR ids IS NULL
     OR cardinality(ids)<>(SELECT count(DISTINCT x) FROM unnest(ids) x)
     OR sales_contract_private.live_turn(s,i,a,proof) IS NOT TRUE THEN RAISE insufficient_privilege; END IF;
  PERFORM FROM public.remote_instances WHERE (id,site_id,user_id)=(i,s,u) AND NOT is_archived FOR SHARE;
  IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  SELECT created_at INTO STRICT admitted FROM public.instance_logs WHERE (id,site_id,user_id,instance_id)=(a,s,u,i);
  PERFORM screen_turn_private.require_native_head(i,a,admitted,true);
  IF applying THEN
    DELETE FROM assistant_review_private.trash t WHERE (t.instance,t.actor,t.site,t.targets)=(i,u,s,ids)
      AND t.issued<=admitted AND t.issued>clock_timestamp()-interval '10 minutes'
      AND assistant_review_private.next_turn(s,u,i,t.action_id,a);
    IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  ELSE
    INSERT INTO assistant_review_private.trash(instance,site,actor,action_id,targets) VALUES(i,s,u,a,ids)
      ON CONFLICT(instance) DO UPDATE SET site=s,actor=u,action_id=a,targets=ids,issued=clock_timestamp();
  END IF;
END $$;
REVOKE ALL ON FUNCTION sales_contract_private.review_record_trash(uuid,uuid,uuid,text,uuid[],boolean) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION sales_contract_private.review_record_trash(uuid,uuid,uuid,text,uuid[],boolean) TO authenticated;
CREATE FUNCTION public.assistant_review_record_trash(p_site uuid,p_instance uuid,p_action uuid,p_proof text,p_ids uuid[],p_apply boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' SET lock_timeout='5s' AS $$
DECLARE target uuid; receipts jsonb:='[]';
BEGIN
  PERFORM sales_contract_private.review_record_trash(p_site,p_instance,p_action,p_proof,p_ids,p_apply);
  IF NOT p_apply THEN RETURN jsonb_build_object('review_count',cardinality(p_ids)); END IF;
  FOREACH target IN ARRAY p_ids LOOP
    receipts:=receipts||jsonb_build_array(public.assistant_trash_record(p_site,target));
  END LOOP;
  RETURN receipts;
END $$;
REVOKE ALL ON FUNCTION public.assistant_review_record_trash(uuid,uuid,uuid,text,uuid[],boolean) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.assistant_review_record_trash(uuid,uuid,uuid,text,uuid[],boolean) TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
