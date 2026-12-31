import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// PGlite runs PostgreSQL in memory, without a server or a developer connection.
// Use a separate module context for its WASM loader as in requirement-budget.
it('freezes legacy Ask inserts without weakening actor, owner, scope or update guards', () => {
  const migration = (file: string) => readFileSync(resolve('supabase/migrations', file), 'utf8');
  const identity = migration('20261119223000_connector_identity_guards.sql');
  const sql = `
    CREATE ROLE authenticated;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT current_setting('ask.actor')::uuid $$;
    CREATE FUNCTION user_can(uuid,text) RETURNS boolean LANGUAGE sql AS $$ SELECT current_setting('ask.allow')='yes' $$;
    CREATE FUNCTION read_workspace_screen_scope(uuid) RETURNS jsonb LANGUAGE sql AS $$ SELECT jsonb_build_object(
      'site_id',$1,'actor_id',auth.uid(),'role','collaborator','location_restricted',false,'blocked_screens','[]'::jsonb) $$;
    CREATE TABLE remote_instances(id uuid PRIMARY KEY, site_id uuid, user_id uuid, is_archived boolean DEFAULT false);
    CREATE TABLE instance_pending_work(message text PRIMARY KEY, instance_id uuid, site_id uuid, user_id uuid,
      activity text NOT NULL DEFAULT 'ask', status text DEFAULT 'pending');
    GRANT USAGE ON SCHEMA auth TO authenticated;
    GRANT SELECT, INSERT, UPDATE ON instance_pending_work, remote_instances TO authenticated;
    ${identity.slice(identity.indexOf('ALTER TABLE public.instance_pending_work'), identity.indexOf('-- Recovery provenance'))}
    ${migration('20261230050000_ask_reasoning_effort.sql')}
    INSERT INTO remote_instances(id,site_id,user_id) VALUES(gen_random_uuid(),gen_random_uuid(),gen_random_uuid());
    INSERT INTO instance_pending_work(message,instance_id,site_id,user_id) SELECT 'old',id,site_id,user_id FROM remote_instances;
    ${migration('20261230060000_snapshot_pending_ask_effort.sql')}
    ${migration('20261231012000_robots_brain_levels.sql')}
    SET ROLE authenticated;
    SET ask.allow='yes';
    DO $$
    DECLARE i remote_instances%ROWTYPE;
    BEGIN
      SELECT * INTO STRICT i FROM remote_instances;
      PERFORM set_config('ask.actor',i.user_id::text,false);
      INSERT INTO instance_pending_work(message,instance_id,site_id) VALUES ('default',i.id,i.site_id);
      UPDATE remote_instances SET reasoning_effort='medium';
      INSERT INTO instance_pending_work(message,instance_id,site_id) VALUES ('omitted',i.id,i.site_id);
      INSERT INTO instance_pending_work(message,instance_id,site_id,reasoning_effort) VALUES
        ('null',i.id,i.site_id,NULL), ('explicit',i.id,i.site_id,'low');
      INSERT INTO instance_pending_work(message,instance_id,site_id,activity) VALUES ('plan',i.id,i.site_id,'plan');
      UPDATE remote_instances SET reasoning_effort='astra-max';
      INSERT INTO instance_pending_work(message,instance_id,site_id) VALUES ('top',i.id,i.site_id);
      UPDATE remote_instances SET reasoning_effort='high';
      BEGIN
        UPDATE remote_instances SET reasoning_effort='astra-ultra';
        RAISE EXCEPTION 'invalid level accepted';
      EXCEPTION WHEN check_violation THEN NULL; END;
      UPDATE instance_pending_work SET status='claimed';
      BEGIN
        UPDATE instance_pending_work SET reasoning_effort='high' WHERE message='omitted';
        RAISE EXCEPTION 'snapshot changed';
      EXCEPTION WHEN insufficient_privilege THEN ASSERT SQLERRM='queued_effort_immutable'; END;
      PERFORM set_config('ask.allow','no',false);
      BEGIN
        INSERT INTO instance_pending_work(message,instance_id,site_id,reasoning_effort) VALUES ('denied',i.id,i.site_id,'high');
        RAISE EXCEPTION 'permission bypassed';
      EXCEPTION WHEN insufficient_privilege THEN ASSERT SQLERRM='effort_permission_required'; END;
      PERFORM set_config('ask.allow','yes',false);
      PERFORM set_config('ask.actor',gen_random_uuid()::text,false);
      INSERT INTO instance_pending_work(message,instance_id,site_id) VALUES ('shared',i.id,i.site_id);
      BEGIN
        INSERT INTO instance_pending_work(message,instance_id,site_id,reasoning_effort) VALUES ('other',i.id,i.site_id,'high');
        RAISE EXCEPTION 'owner bypassed';
      EXCEPTION WHEN insufficient_privilege THEN ASSERT SQLERRM='effort_owner_required'; END;
      BEGIN
        INSERT INTO instance_pending_work(message,instance_id,site_id,user_id) VALUES ('spoofed',i.id,i.site_id,i.user_id);
        RAISE EXCEPTION 'actor bypassed';
      EXCEPTION WHEN insufficient_privilege THEN ASSERT SQLERRM='pending_work_actor_mismatch'; END;
      BEGIN
        INSERT INTO instance_pending_work(message,instance_id,site_id) VALUES ('foreign',i.id,gen_random_uuid());
        RAISE EXCEPTION 'site bypassed';
      EXCEPTION WHEN insufficient_privilege THEN ASSERT SQLERRM='pending_work_instance_scope_mismatch'; END;
    END $$;
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { PGlite } from '@electric-sql/pglite';
    import { readFileSync } from 'node:fs';
    const db = new PGlite();
    try {
      await db.exec(readFileSync(0, 'utf8'));
      const { rows } = await db.query('SELECT message,reasoning_effort FROM instance_pending_work');
      process.stdout.write(JSON.stringify(Object.fromEntries(rows.map(row => [row.message,row.reasoning_effort]))));
    } catch (err) { console.error(err.message,err.where); process.exitCode = 1; }
    finally { await db.close(); }
  `], { encoding: 'utf8', input: sql, timeout: 30_000 });
  expect({ status: result.status, error: result.error?.message, stderr: result.stderr }).toEqual({ status: 0, error: undefined, stderr: '' });
  expect(JSON.parse(result.stdout)).toEqual({ old: null, default: 'medium', omitted: 'medium', null: 'medium',
    explicit: 'low', top: 'astra-max', plan: null, shared: 'medium' });
}, 35_000);