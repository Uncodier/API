BEGIN;
SET LOCAL lock_timeout='5s';

-- A receipt proves the *debit*, not an external dispatch or a search answer.
-- It must remain after the conversation is erased. No user text or bearer.
CREATE SCHEMA IF NOT EXISTS assistant_billing_private;
REVOKE ALL ON SCHEMA assistant_billing_private FROM PUBLIC,anon,authenticated,service_role;
CREATE TABLE assistant_billing_private.search_receipts (
  site_id uuid NOT NULL, operation text NOT NULL CHECK (operation ~ '^[a-f0-9]{64}$'),
  amount numeric NOT NULL CHECK (amount > 0), debited_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(site_id,operation)
);
ALTER TABLE assistant_billing_private.search_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON assistant_billing_private.search_receipts FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.admit_assistant_search_charge(p_site_id uuid,p_operation text,p_amount numeric,
  p_type text,p_description text,p_metadata jsonb,p_requirement_id uuid,p_session_id uuid,p_run_id text,p_generation integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE receipt jsonb;
BEGIN
  IF p_type IS DISTINCT FROM 'web_search' OR p_site_id IS NULL OR p_amount IS NULL OR p_amount<=0
    OR p_amount::text IN ('NaN','Infinity','-Infinity') OR p_operation IS NULL OR p_operation !~ '^[a-f0-9]{64}$'
    OR (p_metadata->>'query_sha256' ~ '^[a-f0-9]{64}$') IS NOT TRUE
    OR num_nonnulls(p_requirement_id,p_session_id,p_run_id,p_generation) NOT IN (0,4)
    THEN RAISE invalid_parameter_value; END IF;
  -- Concurrent insertions wait for the winner to commit or roll back. A lost
  -- reply never issues a second permit, even for the same worker and amount.
  INSERT INTO assistant_billing_private.search_receipts(site_id,operation,amount)
    VALUES (p_site_id,p_operation,p_amount) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success',false,'admitted',false,'operation',p_operation,'state','already_debited');
  END IF;
  p_metadata := jsonb_build_object('query_sha256',p_metadata->>'query_sha256', 'provider','azure_bing',
    'assistant_operation',p_operation) || CASE WHEN p_requirement_id IS NULL THEN '{}'::jsonb
      ELSE jsonb_build_object('requirement_operation_id',p_metadata->>'requirement_operation_id') END;
  IF p_requirement_id IS NOT NULL THEN
    receipt := public.deduct_requirement_tool_credits(p_requirement_id,p_run_id,p_generation,p_session_id,
      p_site_id,p_amount,p_type,p_description,p_metadata);
  ELSE
    receipt := public.deduct_credits(p_site_id,p_amount,p_type,p_description,p_metadata);
  END IF;
  IF receipt @> '{"success":false}' THEN
    DELETE FROM assistant_billing_private.search_receipts WHERE site_id=p_site_id AND operation=p_operation;
    RETURN receipt || jsonb_build_object('admitted',false,'operation',p_operation);
  END IF;
  IF (receipt @> '{"success":true}') IS NOT TRUE THEN RAISE EXCEPTION 'Debit unconfirmed'; END IF;
  RETURN receipt || jsonb_build_object('admitted',true,'operation',p_operation);
END $$;
REVOKE ALL ON FUNCTION public.admit_assistant_search_charge(uuid,text,numeric,text,text,jsonb,uuid,uuid,text,integer)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.admit_assistant_search_charge(uuid,text,numeric,text,text,jsonb,uuid,uuid,text,integer)
  TO service_role;
COMMIT;