import { afterAll, beforeAll, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { recoveryDatabase } from '@/lib/services/robot-instance/test-support/assistant-recovery-fixture';

const rows = recoveryDatabase();
jest.unstable_mockModule('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: rows.from } }));
let capture: typeof import('@/lib/services/robot-instance/assistant-recovery-fingerprint').captureRecoveryNodeFingerprint;
let matches: typeof import('../stalled-turn').matchesStalledNodeGraph;
const db = new PGlite();
beforeAll(async () => {
  ({ captureRecoveryNodeFingerprint: capture } = await import('@/lib/services/robot-instance/assistant-recovery-fingerprint'));
  ({ matchesStalledNodeGraph: matches } = await import('../stalled-turn'));
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TABLE instance_logs(id uuid primary key, instance_id uuid, site_id uuid, user_id uuid, log_type text,
      trusted_user_action boolean, created_at timestamptz, details jsonb);
    CREATE TABLE instance_nodes(id uuid primary key, instance_id uuid, site_id uuid, parent_node_id uuid references instance_nodes,
      type text, status text, prompt jsonb, result jsonb, settings jsonb);
    CREATE TABLE instance_node_contexts(target_node_id uuid references instance_nodes, context_node_id uuid references instance_nodes,
      type text, site_id uuid);`);
  await db.exec(await readFile(new URL('../../../../../../supabase/migrations/20261210021000_pause_stalled_assistant_recovery.sql',import.meta.url),'utf8'));
});
afterAll(() => db.close());

it('the bounded SQL projection matches the executor fingerprint, including ordered direct and implicit parent inputs', async () => {
  const [action,instance,site,user,revision,target,parent,ref] = Array.from({length:8},()=>randomUUID());
  const scope = {userMessageLogId:action,instanceId:instance,siteId:site,userId:user};
  const params = [action,instance,site,user,revision,target,2];
  const inspect = async () => (await db.query<{result:{graph:{linked:unknown[]};version:string}}>(
    'SELECT public.inspect_stalled_assistant_node($1,$2,$3,$4,$5,$6,$7) result',params)).rows[0].result;
  const common = {instance_id:instance,site_id:site};
  rows.tables.instance_nodes = [
    {...common,id:parent,parent_node_id:null,type:'response',status:'completed',prompt:null,result:{text:'Parent'},settings:null},
    {...common,id:ref,parent_node_id:null,type:'response',status:'completed',prompt:{text:'Fuente'},result:{outputs:['Resultado']},settings:{ui_position:{x:1}}},
    {...common,id:target,parent_node_id:parent,type:'publish',status:'running',prompt:{b:23,a:'Résumé'},result:{text:'not an input'},settings:{ui_position:{x:2},model:'test'}},
  ];
  rows.tables.instance_node_contexts = [{target_node_id:target,context_node_id:ref,type:'result',site_id:site}];
  for (const n of rows.tables.instance_nodes) await db.query('INSERT INTO instance_nodes VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [n.id,instance,site,n.parent_node_id,n.type,n.status,n.prompt,n.result,n.settings]);
  await db.query('INSERT INTO instance_node_contexts VALUES($1,$2,$3,$4)',[target,ref,'result',site]);
  const saved = await capture(scope,target);
  await db.query(`INSERT INTO instance_logs VALUES($1,$2,$3,$4,'user_action',true,now(),$5)`,[action,instance,site,user,
    {status:'running',instance_node_id:target,assistant_recovery:{version:1,revision,respawnCount:2,execution:{instanceNodeId:target},nodeFingerprint:saved}}]);
  const observed = await inspect();
  expect(observed.graph.linked).toHaveLength(2);
  expect(matches(observed.graph,target,saved)).toBe(true);
  expect(matches({...observed.graph,linked:[...observed.graph.linked].reverse()},target,saved)).toBe(true);
  await db.query(`UPDATE instance_nodes SET result='{}',settings=settings || '{"ui_position":{"x":5}}'::jsonb WHERE id=$1`,[target]);
  expect(await inspect()).toEqual(observed); // No output or canvas positioning in the returned graph.
  await db.query(`UPDATE instance_nodes SET result='{"text":"edited"}' WHERE id=$1`,[ref]);
  const edited = await inspect();
  expect(edited.version).not.toBe(observed.version); expect(matches(edited.graph,target,saved)).toBe(false);
  rows.tables.instance_nodes[1].result = {text:'edited'};
  expect(matches(edited.graph,target,await capture(scope,target))).toBe(true);
});