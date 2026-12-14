-- Legacy execute_step can leave exhausted history on an immutable, completed
-- step. The executor skips it; keep its evidence without treating it as live.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE OR REPLACE FUNCTION assistant_plan_private.unsafe_step(x jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path='' AS $$
  SELECT coalesce(x->>'status','') IN ('running','active','in-progress') OR
    ((x->>'status'='in_progress' OR cp IS NOT NULL) AND NOT coalesce(
      (x->>'status' IN ('in_progress','cancelled','canceled') OR
        (x->>'status'='completed' AND (NOT cp ? 'inFlight' OR cp @> '{"inFlight":false}')))
      AND cp @> '{"version":1,"state":"exhausted"}'
      AND jsonb_typeof(cp->'messages')='array' AND cp->'messages'<>'[]'::jsonb
      AND NOT cp ?| ARRAY['uncertainToolEffect','inFlightSince','lease_token'] AND NOT cp @> '{"inFlight":true}',false)) OR
    coalesce(x->>'infrastructure_waiting','false') <> 'false' OR coalesce(x->>'infrastructure_circuit_open','false') <> 'false'
    OR x->>'infra_retry_after' IS NOT NULL OR (x->>'status'='pending' AND x->>'started_at' IS NOT NULL)
  FROM (SELECT nullif(x#>'{result,assistant_execution}','null'::jsonb) AS cp) checkpoint;
$$;
COMMIT;