import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { freshPostgres } from '@/lib/procurement/__tests__/fixtures/workflow-postgres';

// Reuse the real admission, current-head, plan receipt and grant guards. The
// offline fixture's relative includes are explicit because psql reads stdin.
it('serializes Send now against real plan admission and reconciles only proven claims and exact run generations', () => {
  const db = freshPostgres();
  try {
    const fixture = readFileSync('supabase/tests/assistant_plan_control/offline.sql','utf8');
    const base = fixture.slice(fixture.indexOf('CREATE ROLE anon;'), fixture.indexOf('\\ir lifecycle.sql'))
      .replace('\\ir deps.sql','\\i supabase/tests/assistant_plan_control/deps.sql')
      .replaceAll('\\ir ../../migrations/', '\\i supabase/migrations/');
    db.query(base);
    db.query(`ALTER TABLE instance_logs ADD COLUMN command_id uuid, ADD COLUMN step_id uuid, ADD COLUMN parent_log_id uuid;
      CREATE TABLE instance_pending_work(id uuid PRIMARY KEY,instance_id uuid,site_id uuid,user_id uuid,actor_verified boolean,
        status text,claimed_at timestamptz,sent_at timestamptz,created_at timestamptz DEFAULT now());
      CREATE SCHEMA assistant_queue_private;
      INSERT INTO instance_pending_work VALUES (fixture.id(77),fixture.id(20),fixture.id(10),fixture.id(1),true,'claimed','2026-12-01T00:00:00Z',NULL);
      SET ROLE service_role; SELECT fixture.action(100);
      SELECT fixture.outcome(fixture.cmd(100,'start'),'start_requested',30);`);
    db.migrate('20261227160000_assistant_queue_reconciliation.sql');
    const revision = randomUUID();
    const settle = (n: number, rev = revision, status = 'cancelled', run = 'NULL') =>
      `SELECT settle_queue_action(fixture.id(10),fixture.id(20),fixture.id(1),fixture.id(${n}),'${rev}',
        '${status}',fixture.id(77),'2026-12-01T00:00:00Z',${run})`;
    const closeBatch = (n: number) => db.query(`UPDATE instance_logs SET details=jsonb_set(details,
      '{assistant_recovery}',((details->'assistant_recovery')-'inFlightKind')||'{"inFlight":false,"revision":"${revision}"}'::jsonb)
      WHERE id=fixture.id(${n})`);
    closeBatch(100);
    expect(db.query(settle(100))).toBe('f');
    expect(db.result(`SET ROLE authenticated; ${settle(100)}`).stderr).toContain('permission denied');
    db.query(`SET ROLE service_role; SELECT fixture.done(100); SELECT fixture.action(101);
      SELECT fixture.outcome(fixture.cmd(101,'pause'),'paused',30); SELECT fixture.done(101); SELECT fixture.action(102)`);
    expect(db.query(settle(102))).toBe('f');
    closeBatch(102);
    expect(db.query(settle(102, randomUUID()))).toBe('f');
    expect(db.query(`SET ROLE service_role; ${settle(102)}`)).toMatch(/t$/);
    expect(db.query(settle(102))).toBe('f');
    expect(db.query(`SELECT details->>'status' FROM instance_logs WHERE id=fixture.id(102)`)).toBe('cancelled');
    expect(db.query(`SELECT status FROM instance_plans WHERE id=fixture.id(30)`)).toBe('paused');
    expect(db.query('SELECT reconcile_queue_claims()')).toBe('0');
    db.query(`INSERT INTO instance_logs(id,site_id,instance_id,user_id,details) VALUES
      (fixture.id(77),fixture.id(10),fixture.id(20),fixture.id(1),
      '{"prompt_source":"assistant_route","execution_mode":"direct","status":"running","queue_claimed_at":"2026-12-01T00:00:00Z",
      "assistant_recovery":{"version":1,"respawnCount":0,"execution":{"executionMode":"direct"}}}')`);
    expect(db.query('SELECT reconcile_queue_claims()')).toBe('0');
    expect(db.query(`SELECT bind_queue_run(fixture.id(77),'run1','queue')`)).toBe('t');
    expect(db.query(`SELECT bind_queue_run(fixture.id(77),'run2','queue')`)).toBe('f');
    expect(db.query('SELECT reconcile_queue_claims()')).toBe('1');
    expect(db.query('SELECT reconcile_queue_claims()')).toBe('0');
    db.query(`INSERT INTO instance_pending_work VALUES (fixture.id(78),fixture.id(20),fixture.id(10),fixture.id(1),true,'pending',NULL,NULL);
      UPDATE assistant_queue_private.runs SET check_after=now()-interval '1 hour'`);
    expect(db.query('SELECT run_id FROM due_queue_runs()')).toBe('run1');
    expect(db.query('SELECT count(*) FROM due_queue_runs()')).toBe('0');
    closeBatch(77);
    expect(db.query(settle(77,revision,'completed',"'run2'"))).toBe('f');
    expect(db.query(settle(77,revision,'completed',"'run1'"))).toBe('t');
    expect(db.query(`SELECT details->>'status' FROM instance_logs WHERE id=fixture.id(77)`)).toBe('completed');
  } finally { db.stop(); }
}, 20000);