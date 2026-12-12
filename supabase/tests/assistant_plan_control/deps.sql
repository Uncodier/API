-- Execute just the prerequisite definitions from their versioned migrations, not unrelated DDL.
-- Run psql from the API repository root.
CREATE ROLE connector_result_reader;
\set keyed `sed -n '/^CREATE TABLE connector_result_private.direct_ask_submissions/,/^-- This journal/{ /^-- This journal/d; p; }' supabase/migrations/20261123020000_connector_direct_receipts.sql`
:keyed
\set head `sed -n '/^CREATE TABLE connector_result_private.record_turn_heads/,/^-- The ingress parses links/{ /^-- The ingress parses links/d; p; }' supabase/migrations/20261126020000_ask_linked_records.sql`
:head
\set candidates `sed -n '/^CREATE FUNCTION public.robot_instance_requirement_candidates/,/^REVOKE ALL ON FUNCTION public.robot_instance_requirement_candidates/p' supabase/migrations/20261003180001_robot_instance_requirement_deletion_rpc.sql`
:candidates
\set cancel_guard `sed -n '/^CREATE OR REPLACE FUNCTION public.guard_cancelled_instance_plan()/,/^COMMIT;/{ /^COMMIT;/d; p; }' ../market-fit/supabase/migrations/20261020000000_cancel_quiescent_instance_plan.sql`
:cancel_guard
