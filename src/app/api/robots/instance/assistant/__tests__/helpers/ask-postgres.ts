import { readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { freshPostgres, postgresBinDirectory } from '@/lib/procurement/__tests__/fixtures/workflow-postgres';

const execute = promisify(execFile);
const quote = (v: unknown) => `'${(typeof v === 'string' ? v : JSON.stringify(v)).replaceAll("'", "''")}'`;
const ident = (v: string) => {
  if (!/^[a-z_]+$/.test(v)) throw new Error('Unexpected test identifier');
  return `"${v}"`;
};
const field = (v: string) => {
  const parts = v.split('->>');
  return parts.length === 1 ? ident(v) : `${ident(parts[0])}->>${quote(parts[1])}`;
};

// Minimal translation of the writer's PostgREST calls. Independent psql
// processes run the actual SELECT/INSERT/RETURNING and observe their SQLSTATE.
// No PostgREST server, developer connection settings, TCP, or migrations.
export function askPostgres() {
  const db = freshPostgres();
  const socket = db.query('SHOW unix_socket_directories;');
  const psql = join(postgresBinDirectory(), 'psql');
  db.query(`CREATE TABLE sites (id uuid PRIMARY KEY, user_id uuid NOT NULL);
    CREATE TABLE remote_instances (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), site_id uuid REFERENCES sites,
      user_id uuid, created_by uuid, status text, is_archived boolean DEFAULT false, name text, instance_type text, timeout_hours integer,
      updated_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE instance_pending_work(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),instance_id uuid,site_id uuid,user_id uuid,
      activity text,message text,status text DEFAULT 'pending',actor_verified boolean DEFAULT true,
      created_at timestamptz,claimed_at timestamptz,sent_at timestamptz);
    CREATE TABLE instance_nodes (id uuid PRIMARY KEY, site_id uuid, instance_id uuid, type text NOT NULL);
    CREATE TABLE instance_logs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), log_type text NOT NULL, level text,
      trusted_user_action boolean NOT NULL, site_id uuid REFERENCES sites, user_id uuid, message text NOT NULL, details jsonb,
      instance_id uuid REFERENCES remote_instances);
  `);
  // Exercise the real atomic guard with the same SQL INSERT as a legacy
  // non-JWT caller, without installing the unrelated Canvas/media tables.
  db.query('CREATE SCHEMA screen_turn_private; CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;');
  db.query(`CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$SELECT current_setting('ask.actor',true)::uuid$$;
    CREATE FUNCTION public.read_workspace_screen_scope(uuid) RETURNS jsonb LANGUAGE sql AS $$SELECT jsonb_build_object(
      'actor_id',auth.uid(),'site_id',$1,'role','collaborator','location_restricted',false,'blocked_screens','[]'::jsonb)$$;
    CREATE FUNCTION public.user_can(uuid,text) RETURNS boolean LANGUAGE sql AS $$SELECT current_setting('ask.allowed',true)='yes'$$;
    GRANT USAGE ON SCHEMA auth TO authenticated;
    GRANT SELECT,UPDATE,INSERT ON remote_instances,instance_pending_work TO authenticated;`);
  db.query(readFileSync('supabase/migrations/20261230050000_ask_reasoning_effort.sql','utf8'));
  db.query(readFileSync('supabase/migrations/20261230060000_snapshot_pending_ask_effort.sql','utf8'));
  db.query(readFileSync('supabase/migrations/20261231012000_robots_brain_levels.sql','utf8'));
  const migration=readFileSync('supabase/migrations/20261210013000_screen_assistant_admission.sql','utf8');
  const guardStart = migration.indexOf('CREATE FUNCTION screen_turn_private.guard_generic_node()');
  const guardEnd = migration.indexOf('NOTIFY pgrst', guardStart);
  if (guardStart < 0 || guardEnd <= guardStart) throw new Error('Generic node admission guard not found in the migration');
  db.query(migration.slice(guardStart, guardEnd));
  let loseInsertAck = false;
  const from = (table: string) => {
    let columns = '*', inserted: Record<string, unknown> | undefined, patch: Record<string, unknown> | undefined;
    const conditions: string[] = [];
    const read = async () => {
      const where = conditions.join(' AND ');
      const statement = patch && where
        ? `UPDATE ${ident(table)} SET ${Object.entries(patch).map(([key,value])=>`${ident(key)}=${value===null?'NULL':quote(value)}`).join(',')}
          WHERE ${where} RETURNING ${columns}`
        : inserted
        ? `INSERT INTO ${ident(table)} (${Object.keys(inserted).map(ident)}) VALUES (${Object.values(inserted).map(quote)}) RETURNING ${columns}`
        : `SELECT ${columns} FROM ${ident(table)} WHERE ${where}`;
      try {
        const { stdout } = await execute(psql, ['-XqwAt', '-h', socket, '-U', 'postgres', '-d', 'postgres',
          '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', '-c', `WITH r AS (${statement}) SELECT row_to_json(r) FROM r`],
          { env: { NODE_ENV: 'test', PATH: process.env.PATH, HOME: socket, LC_ALL: 'C' }, encoding: 'utf8', timeout: 5000 });
        if (inserted && table === 'instance_logs' && loseInsertAck) {
          loseInsertAck = false;
          return { data: null, error: { code: '', message: 'Acknowledgement unavailable' } };
        }
        return { data: stdout.trim() ? JSON.parse(stdout.trim()) : null, error: null };
      } catch (err) {
        const state = String((err as { stderr?: string }).stderr).match(/ERROR:\s+([A-Z0-9]{5}):/)?.[1];
        const guarded=String((err as { stderr?: string }).stderr).match(/ERROR:\s+P0001:\s+(screen_node_required|generic_node_unavailable)\b/);
        if(guarded) return {data:null,error:{code:'P0001',message:guarded[1]}};
        if (state !== '23505') throw err;
        return { data: null, error: { code: state, message: 'Duplicate key' } };
      }
    };
    const q = {
      select: (names: string) => {
        columns = names.split(',').map(part => {
          const [left, right] = part.trim().split(':');
          return right ? `${field(right)} AS ${ident(left)}` : ident(left);
        }).join(',');
        return q;
      },
      abortSignal: () => q,
      eq: (name: string, value: unknown) => { conditions.push(`${field(name)}=${quote(value)}`); return q; },
      update: (value: Record<string, unknown>) => { patch = value; return q; },
      insert: (value: Record<string, unknown>) => { inserted = value; return q; }, single: read, maybeSingle: read,
    };
    return q;
  };
  return { ...db, from, loseNextActionAck: () => { loseInsertAck = true; } };
}
