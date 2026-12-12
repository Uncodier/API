import { randomUUID } from 'node:crypto';
import { freshPostgres } from '@/lib/procurement/__tests__/fixtures/workflow-postgres';

it('delegates trash to the actor with RLS and refuses cross-site, protected and unconfirmed removals', () => {
  const db = freshPostgres();
  const [site, actor, record, protectedRecord, foreign] = Array.from({ length: 5 }, () => randomUUID());
  const invoke = (s: string, a: string, id: string, role = 'service_role') =>
    db.query(`SET ROLE ${role}; SELECT assistant_trash_record('${s}','${a}','${id}')->>'id'`);
  try {
    db.query(`CREATE ROLE authenticated; CREATE ROLE anon; CREATE ROLE service_role BYPASSRLS;
      CREATE TABLE records(id uuid PRIMARY KEY, site_id uuid, deleted_at timestamptz, source_type text, source_id text);
      INSERT INTO records VALUES ('${record}','${site}',null,null,null), ('${protectedRecord}','${site}',null,'feedback','123');
      CREATE FUNCTION site_user_has_effective_access(uuid,uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT $1='${site}' $$;
      REVOKE EXECUTE ON FUNCTION site_user_has_effective_access(uuid,uuid) FROM PUBLIC;
      CREATE FUNCTION user_can(uuid,text) RETURNS boolean LANGUAGE sql AS $$ SELECT $2='delete' $$;
      GRANT SELECT, UPDATE, DELETE ON records TO authenticated;
      ALTER TABLE records ENABLE ROW LEVEL SECURITY;
      CREATE POLICY actor ON records TO authenticated USING (current_setting('request.jwt.claim.sub',true)='${actor}');
      CREATE FUNCTION trash_record(uuid) RETURNS jsonb LANGUAGE sql AS $$
        UPDATE public.records SET deleted_at=now() WHERE id=$1 RETURNING jsonb_build_object('id',id,'site_id',site_id) $$;
      REVOKE ALL ON FUNCTION trash_record(uuid) FROM PUBLIC; GRANT EXECUTE ON FUNCTION trash_record(uuid) TO authenticated;`);
    db.migrate('20261211190000_assistant_record_trash.sql');
    expect(() => invoke(site, actor, record, 'authenticated')).toThrow(/permission denied/);
    expect(() => invoke(foreign, actor, record)).toThrow(/access denied/);
    expect(() => invoke(site, foreign, record)).toThrow(/access denied/);
    expect(() => invoke(site, actor, protectedRecord)).toThrow(/access denied/);
    expect(invoke(site, actor, record)).toContain(record);
    expect(db.query(`SELECT deleted_at IS NOT NULL FROM records WHERE id='${record}'`)).toBe('t');
    expect(() => invoke(site, actor, record)).toThrow(/access denied/);
    db.query(`UPDATE records SET deleted_at=NULL; CREATE OR REPLACE FUNCTION trash_record(uuid) RETURNS jsonb LANGUAGE sql AS $$
      DELETE FROM public.records WHERE id=$1 RETURNING '{}'::jsonb $$;`);
    expect(() => invoke(site, actor, record)).toThrow(/Unconfirmed/);
    expect(db.query(`SELECT count(*) FROM records`)).toBe('2');
  } finally { db.stop(); }
}, 30000);