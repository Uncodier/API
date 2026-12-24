import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { freshPostgres, postgresBinDirectory } from '@/lib/procurement/__tests__/fixtures/workflow-postgres';

it('A8/A10: conflicting claims abort the entire migration; an invalid head cannot starve other instances', () => {
  const db = freshPostgres();
  try {
    const [blocked,ready,site,user,first,second,third] = Array.from({length:7},()=>randomUUID());
    db.query(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
      CREATE TABLE remote_instances(id uuid PRIMARY KEY,site_id uuid,is_archived boolean DEFAULT false);
      CREATE TABLE instance_logs(id uuid PRIMARY KEY,site_id uuid,instance_id uuid,log_type text,trusted_user_action boolean,details jsonb);
      CREATE TABLE instance_pending_work(id uuid PRIMARY KEY,site_id uuid,instance_id uuid,user_id uuid,actor_verified boolean,
        status text,created_at timestamptz,claimed_at timestamptz,message text);
      INSERT INTO remote_instances VALUES ('${blocked}','${site}',false),('${ready}','${site}',false);
      INSERT INTO instance_pending_work VALUES
        ('${first}','${site}','${blocked}','${user}',true,'claimed','2026-12-01',now(),'one'),
        ('${second}','${site}','${blocked}','${user}',true,'claimed','2026-12-02',now(),'two');`);
    const migration = readFileSync('supabase/migrations/20261224002000_pending_work_signals.sql','utf8');
    const old = db.query('SELECT jsonb_agg(w ORDER BY id) FROM instance_pending_work w');
    expect(db.result(migration).stderr).toContain('Multiple pending claims');
    expect(db.query('SELECT jsonb_agg(w ORDER BY id) FROM instance_pending_work w')).toBe(old);
    expect(db.query("SELECT to_regclass('public.instance_pending_single_claim')")).toBe('');
    // Replace the synthetic dataset, never infer delivery from a claim's age.
    db.query(`TRUNCATE instance_pending_work; INSERT INTO instance_pending_work VALUES
      ('${first}','${site}','${blocked}','${user}',false,'pending','2026-12-01',NULL,'old'),
      ('${second}','${site}','${blocked}','${user}',true,'pending','2026-12-02',NULL,'behind old'),
      ('${third}','${site}','${ready}','${user}',true,'pending','2026-12-03',NULL,'ready');`);
    db.query(migration);
    expect(db.query('SELECT id FROM load_ready_pending_work(1)')).toBe(third);
    expect(db.query('SELECT id FROM load_ready_pending_work(1)')).toBe('');
    expect(db.query(`SELECT count(*) FROM instance_pending_work WHERE instance_id='${blocked}' AND status='pending'`)).toBe('2');
  } finally { db.stop(); }
}, 20000);

it('A8: enqueue + release notify by scope; signal, duplicate and sweep serialize FIFO on independent connections', async () => {
  const db = freshPostgres();
  try {
    const [instance,site,user,first,second] = Array.from({length:5},()=>randomUUID());
    const secret = randomBytes(32).toString('hex');
    db.query(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
      CREATE TABLE remote_instances(id uuid PRIMARY KEY,site_id uuid,is_archived boolean DEFAULT false);
      CREATE TABLE instance_logs(id uuid PRIMARY KEY,site_id uuid,instance_id uuid,log_type text,trusted_user_action boolean,details jsonb);
      CREATE TABLE instance_pending_work(id uuid PRIMARY KEY,site_id uuid,instance_id uuid,user_id uuid,actor_verified boolean,
        status text,created_at timestamptz,claimed_at timestamptz,message text);
      CREATE SCHEMA vault; CREATE SCHEMA net;
      CREATE TABLE vault.decrypted_secrets(name text,decrypted_secret text);
      INSERT INTO vault.decrypted_secrets VALUES ('workflow_webhook_url','https://example.invalid/api/workflow/webhook'),
        ('workflow_webhook_api_key','${secret}');
      CREATE TABLE net.requests(body jsonb);
      CREATE FUNCTION net.http_post(url text,body jsonb,params jsonb,headers jsonb,timeout_milliseconds integer)
        RETURNS bigint LANGUAGE plpgsql AS $$ BEGIN INSERT INTO net.requests VALUES (body); RETURN 1; END $$;
      INSERT INTO remote_instances VALUES ('${instance}','${site}',false);`);
    db.migrate('20260921183000_load_ready_pending_work.sql');
    db.migrate('20261224002000_pending_work_signals.sql');
    const item = (id:string,day:number)=>`INSERT INTO instance_pending_work VALUES
      ('${id}','${site}','${instance}','${user}',true,'pending','2026-12-0${day}',NULL,'Private prompt')`;
    db.query(item(first,1));
    expect(db.query('SELECT count(*) FROM net.requests')).toBe('0');
    db.query(`INSERT INTO assistant_queue_private.rehearsal VALUES (true); ${item(second,2)};`);
    const socket = db.query('SHOW unix_socket_directories');
    const psql = join(postgresBinDirectory(), 'psql');
    const run = async (sql: string) => (await promisify(execFile)(psql,
      ['-XqAt','-h',socket,'-U','postgres','-d','postgres','-v','ON_ERROR_STOP=1','-c',`SET ROLE service_role; ${sql}`],
      {env:{NODE_ENV:'test',PATH:process.env.PATH,HOME:socket,LC_ALL:'C'},timeout:5000})).stdout.trim();
    const signal = `SELECT id FROM claim_ready_pending_work('${site}','${instance}',1)`;
    const sweep = 'SELECT id FROM load_ready_pending_work(200)';
    expect(await run(signal.replace(site,randomUUID()))).toBe('');
    expect(db.result(`SET ROLE authenticated; ${signal}`).status).not.toBe(0);
    const winners = await Promise.all([run(signal),run(signal),run(sweep)]);
    expect(winners.filter(Boolean)).toEqual([first]);
    expect(await run(sweep)).toBe(''); // elapsed time alone cannot release ambiguous dispatch
    db.query(`INSERT INTO instance_logs VALUES ('${first}','${site}','${instance}','user_action',true,'{"status":"running"}');
      UPDATE instance_pending_work SET status='sent' WHERE id='${first}';`);
    expect(await run(signal)).toBe('');
    db.query(`UPDATE instance_logs SET details='{"status":"completed"}' WHERE id='${first}'`);
    const events = JSON.parse(db.query('SELECT jsonb_agg(body) FROM net.requests'));
    expect(events).toHaveLength(3);
    for (const event of events) expect(event.record).toEqual({site_id:site,instance_id:instance});
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(JSON.stringify(events)).not.toContain('Private prompt');
    // Simulate dropped release event: the unchanged scheduled entry consumes it.
    expect(await run(sweep)).toBe(second);
    expect(await run(signal)).toBe('');
  } finally { db.stop(); }
}, 20000);