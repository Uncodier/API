import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { freshPostgres, postgresBinDirectory } from '@/lib/procurement/__tests__/fixtures/workflow-postgres';

it('commits only one segment with the exact active turn; other workers and stale reads cannot advance it', async () => {
  const db = freshPostgres();
  try {
    const [action, instance, site, user, revision, turn] = Array.from({length: 6}, () => randomUUID());
    const initial = { version:1, respawnCount:0, execution:{}, inFlight:true, inFlightKind:'turn', revision, turnId:turn };
    db.query(`CREATE ROLE service_role; CREATE ROLE anon; CREATE ROLE authenticated;
      CREATE TABLE instance_logs(id uuid PRIMARY KEY, instance_id uuid, site_id uuid, user_id uuid,
        trusted_user_action boolean, log_type text, details jsonb);
      INSERT INTO instance_logs VALUES('${action}','${instance}','${site}','${user}',true,'user_action',
        '${JSON.stringify({status:'running',assistant_recovery:initial})}');`);
    db.migrate('20261224001000_assistant_history_segments.sql');
    const socket = db.query('SHOW unix_socket_directories');
    const session = async (sql: string) => (await promisify(execFile)(join(postgresBinDirectory(), 'psql'),
      ['-XqAt','-h',socket,'-U','postgres','-d','postgres','-v','ON_ERROR_STOP=1','-c',`SET ROLE service_role; ${sql}`],
      {env:{NODE_ENV:'test',PATH:process.env.PATH,HOME:socket,LC_ALL:'C'},timeout:5000})).stdout.trim();
    const identity = `'${action}','${instance}','${site}','${user}'`;
    const digest = 'a'.repeat(64);
    const commit = (id: string) => `SELECT commit_assistant_history_segment(${identity},'${revision}',0,'${id}',
      '${JSON.stringify({status:'running',assistant_recovery:{version:1,respawnCount:0,execution:{},inFlight:false,
        revision:randomUUID(),messages:[],history:{digest,through:1}}})}', '[{"role":"assistant","content":"Closed"}]');`;
    expect(await session(commit(randomUUID()))).toBe('f');
    const contenders = await Promise.all([session(commit(turn)),session(commit(turn))]);
    expect(contenders.sort()).toEqual(['f','t']);
    expect(db.query('SELECT count(*) FROM assistant_history_private.segments')).toBe('1');
    const latest = db.query(`SELECT details#>>'{assistant_recovery,revision}' FROM instance_logs`);
    const read = (id: string) => `SELECT read_assistant_history_segment(${identity},'${id}','${digest}');`;
    expect(await session(read(revision))).toBe('');
    expect(JSON.parse(await session(read(latest))).rows[0].content).toBe('Closed');
    expect(db.result(`SET ROLE authenticated; ${read(latest)}`).status).not.toBe(0);
    db.query('DELETE FROM instance_logs');
    expect(db.query('SELECT count(*) FROM assistant_history_private.segments')).toBe('0');
  } finally { db.stop(); }
}, 20000);