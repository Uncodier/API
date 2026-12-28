BEGIN;
SET LOCAL lock_timeout = '5s';

-- The HR bridge and assistant drafts schedule expiry as the migration owner.
CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;
GRANT USAGE ON SCHEMA cron TO postgres;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA cron TO postgres;

COMMIT;