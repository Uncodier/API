-- requirements.source is business metadata, not the delegated session UUID.
-- Patch only the claim comparison in the known 20261229031700 function;
-- CREATE OR REPLACE retains its signature, owner, grants and dependencies.
DO $migration$
DECLARE
  target regprocedure := 'assistant_business_private.lead_batch(uuid,uuid,uuid,uuid,text,jsonb,uuid,integer,uuid,integer,text,text)'::regprocedure;
  original constant text := '(m.site_id,m.session_id,m.generation)=(s,source,epoch)';
  corrected constant text := '(m.site_id,m.session_id,m.generation)=(s,lead_batch.source,epoch)';
  definition text;
  digest text;
BEGIN
  PERFORM set_config('lock_timeout','5s',true);
  SELECT pg_get_functiondef(oid), encode(sha256(convert_to(prosrc,'UTF8')),'hex')
    INTO STRICT definition, digest FROM pg_proc WHERE oid=target;
  IF digest='3269cbeebd56c4955b249815ef6581a63bc4682327e768b826407958c7e8d6e4' THEN RETURN; END IF;
  IF digest<>'d0db87228058c5afe50ec7e02a830325a157f9a28501e01a8d6b5d2be36b9968'
    OR cardinality(string_to_array(definition,original))<>2 THEN
    RAISE EXCEPTION 'Unexpected lead_batch definition; review before changing session binding';
  END IF;
  EXECUTE replace(definition,original,corrected);
END $migration$;