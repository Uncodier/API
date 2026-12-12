BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- Scan historical logs without holding the installation's exclusive table lock.
ALTER TABLE public.instance_logs VALIDATE CONSTRAINT instance_logs_generic_node_checked_check;
COMMIT;