# Cancel a retired orphan plan — locally tested; not deployed

Version `20261215210000`, name `cancel_retired_orphan_plan`. API and canonical `makinari-db-scheme` have identical `supabase/migrations/20261215210000_cancel_retired_orphan_plan.sql` (SHA-256 `b4703c5649dfe1ae7f1de996ddec6b38a47b0021ee7d73ee40b96e429da40843`). No automatic cancellation, history rewrite or work dispatch.

The UI already calls `public.cancel_quiescent_instance_plan(uuid,uuid)` once and validates its receipt. The wrapper OID, owner, grants, location/parent checks and body are untouched. No second endpoint or fallback. The existing Ask RPC keeps its receipt, actor, head and ownership checks. The additional case requires a privately marked `reconciliation_required` pause with matching origin, no orphan row, a single recognized v2 running checkpoint and no current work on the standalone instance. Instance status may be running, paused or stopped; an expired-looking lease is **not** assumed free. The authorized UI transition advances the private binding atomically; direct browser transitions and stale step/status writes remain rejected. Terminal cancellation preserves evidence but does not reverse or reconcile an earlier external effect.

Only the retained checkpoint of the privately marked manager-cancelled step is exempted from the two busy scans. Other unsafe steps and sandbox/infra evidence still block new starts. A manual start of the ambiguous **paused** plan is still blocked. The known optional effect gate UUID is retained as history; it is not proof of an external effect. No change for unrecognized checkpoints (including other extra effect markers), unmarked cancelled histories, or active claims.

## Local test

From `API`, use the socket-only PostgreSQL commands in the header of `supabase/tests/assistant_plan_control/offline.sql`. Requires PG17, contrib `dblink` and siblings `market-fit` and `makinari-db-scheme`. The full fixture passed on PostgreSQL 17.11, including legacy authorization/races. `wrapped_cancel_deps.sql` loads the canonical serialized callee, original wrapper and actual wrapper amendment, with fixture ACL readers. `cancel_retired_orphan.sql` exercises a real claim/pause, both public cancellation paths, unchanged wrapper catalog, denied location/parent/role, live Ask/node/provider/workspace/pending work, immutable evidence, stale writes, new Ask start/read, new orphan enqueue/claim, and rejection without the private marker.

## Operator procedure (not executed on a hosted database)

1. From the canonical repository, check the intended project and use an approved session connection with verified TLS and the migration owner. Do not pass credentials in command arguments. Rehearse on a disposable staging clone. In a read-only transaction verify the version is absent, the prerequisites are present, and save the wrapper snapshot. If the version already exists, verify its hash and catalog; do not replay. Stop on drift; do not edit the wrapped RPC or push unrelated pending migrations.

   ```sql
   SELECT version,name FROM supabase_migrations.schema_migrations
   WHERE version IN ('20261130210000','20261212023000','20261214010000','20261214020000','20261214030000','20261215013000','20261215210000') ORDER BY version;
   SELECT oid,proowner,proacl,proconfig,md5(prosrc) FROM pg_proc
   WHERE oid='public.cancel_quiescent_instance_plan(uuid,uuid)'::regprocedure;
   ```

2. In the canonical repo root, use the following block. `end=ROLLBACK` rehearses the exact DDL and history insert. For the separately approved install, verify the target again and run the same block with `end=COMMIT`. It replaces the file's final commit so **DDL and version history are atomic**.

   ```sh
   set -eu
   : "${PGSERVICE:?set the approved verified target service}"
   export PGSERVICE PGSSLMODE=verify-full
   end=ROLLBACK
   f=supabase/migrations/20261215210000_cancel_retired_orphan_plan.sql
   cmp "$f" "../API/$f"
   tx=$(mktemp); trap 'rm -f "$tx"' EXIT
   python3 - "$f" "$end" >"$tx" <<'PY'
   import hashlib, pathlib, sys
   data = pathlib.Path(sys.argv[1]).read_bytes()
   assert hashlib.sha256(data).hexdigest() == 'b4703c5649dfe1ae7f1de996ddec6b38a47b0021ee7d73ee40b96e429da40843'
   src = data.decode(); body, rest = src.rsplit('\nCOMMIT;', 1)
   assert not rest.strip() and src.count('\nBEGIN;') == 1 and '$source$' not in src
   assert sys.argv[2] in ('COMMIT', 'ROLLBACK')
   print(body.replace('\nBEGIN;', "\nBEGIN;\nSET LOCAL statement_timeout='30s';", 1))
   print("INSERT INTO supabase_migrations.schema_migrations(version,name,statements) VALUES "
         "('20261215210000','cancel_retired_orphan_plan',ARRAY[$source$" + src + "$source$]);")
   print(sys.argv[2] + ';')
   PY
   psql -X -w -v ON_ERROR_STOP=1 -f "$tx"
   ```

3. Reconnect read-only. Expect no history/helper after rehearsal; after commit compare the wrapper snapshot unchanged and verify the source and function hashes below. No public interface changed, so no PostgREST reload, UI or API deployment is required for this SQL correction. If acknowledgement is lost, inspect history/catalog; do not retry a mutation or test on a customer plan.

   ```sql
   BEGIN READ ONLY;
   SELECT name,encode(sha256(convert_to(statements[1],'UTF8')),'hex') FROM supabase_migrations.schema_migrations WHERE version='20261215210000';
   SELECT oid::regprocedure,md5(prosrc) FROM pg_proc WHERE oid IN (
     'public.cancel_quiescent_instance_plan(uuid,uuid)'::regprocedure,
     'location_acl_private.original_4379393(uuid,uuid)'::regprocedure,
     'assistant_plan_private.guard_plan_write()'::regprocedure,
     'assistant_plan_private.busy(public.remote_instances,uuid,uuid,text)'::regprocedure,
     'assistant_plan_private.orphan_busy(public.remote_instances,uuid,uuid,uuid)'::regprocedure,
     'assistant_plan_private.retired_cancel_history(public.instance_plans,jsonb)'::regprocedure,
     'assistant_plan_private.retired_cancel_target(public.remote_instances,public.instance_plans)'::regprocedure,
     'assistant_plan_private.retired_checkpoint(jsonb)'::regprocedure) ORDER BY proname;
   ROLLBACK;
   ```

   | Function | Expected `md5(prosrc)` |
   | --- | --- |
   | busy | `5359508d6be8bc9f03a2e90f38827915` |
   | cancel_quiescent_instance_plan (unchanged) | `b1e47cafff650e703d527269cddb961c` |
   | guard_plan_write | `ae122db7dc633cb8c303df86862fdc3a` |
   | original_4379393 | `b74bd45eb93431572ea835bf159db395` |
   | orphan_busy | `cc30019427f6e33ca7337400553304bd` |
   | retired_cancel_history | `1f2658f597ff1717b6c2bd676d5d9b37` |
   | retired_cancel_target | `05fd2567409265250dfc2998982fdd29` |
   | retired_checkpoint | `55a087df216bdef8231ceefaee25988b` |