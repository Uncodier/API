import { spawnSync } from 'node:child_process';
import { it, expect } from '@jest/globals';

it('verifies atomic exact admission and service-only dispatch authority in isolated PostgreSQL WASM', () => {
  const child = spawnSync(process.execPath, ['--input-type=module', '-'], { encoding: 'utf8', timeout: 30_000, input: `
    import { PGlite } from '@electric-sql/pglite';
    import { readFileSync } from 'node:fs';
    import { randomUUID } from 'node:crypto';
    import assert from 'node:assert/strict';
    const db = new PGlite();
    await db.exec(\`CREATE ROLE authenticated; CREATE ROLE anon; CREATE ROLE service_role BYPASSRLS;
      ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO anon, authenticated;
      CREATE TABLE instance_logs(id uuid PRIMARY KEY, instance_id uuid, site_id uuid, user_id uuid,
        level text, log_type text, trusted_user_action boolean, message text, details jsonb);
      GRANT SELECT,INSERT,UPDATE ON instance_logs TO service_role;\`);
    await db.exec(readFileSync('supabase/migrations/20261130200000_gear_ingress_receipts.sql', 'utf8'));
    const args = Array.from({length:5}, () => randomUUID());
    const [id, owner, instance, site] = args;
    const admit = (values = args) => db.query("select admit_gear_ingress_action($1,$2,$3,$4,$5,'test',$6)", [...values,JSON.stringify({status:'running'})]);
    await db.exec('SET ROLE service_role');
    await db.query("insert into gear_ingress_receipts(action_id,binding,phase,owner,site_id) values ($1,'test','preparing',$2,$3)", [id,owner,site]);
    await admit(); await admit();
    assert.equal((await db.query('select * from instance_logs')).rows.length, 1);
    await assert.rejects(admit([id,randomUUID(),...args.slice(2)]));
    await assert.rejects(admit([id,owner,randomUUID(),...args.slice(3)]));
    await db.exec("update instance_logs set details=jsonb_set(details,'{status}',to_jsonb('stopped'::text))");
    await assert.rejects(admit(), /scope changed/);
    await db.exec("update gear_ingress_receipts set phase='dispatching'");
    for (const role of ['authenticated','anon']) {
      await db.exec('SET ROLE ' + role);
      await db.exec(\`update instance_logs set details='{"dispatch":"pending"}'\`);
      await assert.rejects(db.exec("update gear_ingress_receipts set phase='preparing'"), /permission denied/);
      await assert.rejects(db.exec('select * from gear_ingress_receipts'), /permission denied/);
      await assert.rejects(admit(), /permission denied/);
    }
    await db.exec('SET ROLE service_role');
    await assert.rejects(admit());
    assert.equal((await db.query("update gear_ingress_receipts set owner=null where phase='preparing' and owner=$1 returning action_id",[owner])).rows.length,0);
    // Existing logs from another protocol never become reclaimable pending actions.
    const other = randomUUID();
    await db.query('insert into instance_logs(id) values ($1)',[other]);
    await db.query("insert into gear_ingress_receipts(action_id,binding,phase,owner,site_id) values ($1,'test','preparing',$2,$3)",[other,owner,site]);
    await assert.rejects(admit([other,...args.slice(1)]), /duplicate key/);
    assert.equal((await db.query('select admitted from gear_ingress_receipts where action_id=$1',[other])).rows[0].admitted,false);
    await db.close();
  ` });
  if (child.status !== 0) throw new Error(child.stderr || String(child.error));
  expect(child.status).toBe(0);
}, 40_000);
