import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { freshPostgres } from '@/lib/procurement/__tests__/fixtures/workflow-postgres';

it('installs as a non-superuser; only a current authenticated owner may trash an RLS-visible target', () => {
  const db = freshPostgres();
  const [site, actor, other, record, protectedId, hidden, foreign, linked, coOwner] = Array.from({length:9},()=>randomUUID());
  const sql = readFileSync('supabase/migrations/20261211190000_assistant_record_trash.sql','utf8');
  const invoke = (s:string, who:string, id:string, role='authenticated', anonymous=false) => db.query(`SET ROLE ${role};
    SET request.jwt.claims='${JSON.stringify({sub:who,role,is_anonymous:anonymous})}'; SELECT public.assistant_trash_record('${s}','${id}')->'record'->>'id';`);
  try {
    db.query(`CREATE ROLE authenticated; CREATE ROLE anon; CREATE ROLE service_role BYPASSRLS;
      CREATE ROLE installer CREATEROLE; GRANT authenticated TO installer WITH ADMIN OPTION;
      GRANT CREATE ON SCHEMA public TO installer WITH GRANT OPTION; CREATE SCHEMA auth;
      CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('request.jwt.claims',true),'')::jsonb$$;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT (auth.jwt()->>'sub')::uuid$$;
      GRANT USAGE ON SCHEMA auth TO authenticated;
      CREATE TABLE sites(id uuid,user_id uuid,archived_at timestamptz);
      CREATE TABLE site_ownership(site_id uuid,user_id uuid);
      INSERT INTO sites VALUES ('${site}','${actor}',NULL); INSERT INTO site_ownership VALUES ('${site}','${coOwner}');
      GRANT SELECT ON sites,site_ownership TO authenticated;
      CREATE TABLE records(id uuid PRIMARY KEY,site_id uuid,deleted_at timestamptz,source_type text,source_id text,visible boolean);
      INSERT INTO records SELECT x::uuid,'${site}',NULL,NULL,NULL,true FROM unnest(ARRAY['${record}','${protectedId}','${hidden}','${linked}']) x;
      UPDATE records SET source_type='feedback' WHERE id='${protectedId}'; UPDATE records SET visible=false WHERE id='${hidden}';
      CREATE FUNCTION site_user_has_effective_access(uuid,uuid) RETURNS boolean LANGUAGE sql AS $$SELECT $1='${site}'$$;
      ALTER FUNCTION site_user_has_effective_access(uuid,uuid) OWNER TO installer;
      REVOKE ALL ON FUNCTION site_user_has_effective_access(uuid,uuid) FROM PUBLIC;
      CREATE FUNCTION user_can(uuid,text) RETURNS boolean LANGUAGE sql AS $$SELECT $2='delete'$$;
      GRANT SELECT, UPDATE, DELETE ON records TO authenticated; ALTER TABLE records ENABLE ROW LEVEL SECURITY;
      CREATE POLICY actor ON records TO authenticated USING (visible AND auth.uid() IS NOT NULL);
      CREATE FUNCTION trash_record(uuid) RETURNS jsonb LANGUAGE sql AS $$
        UPDATE public.records SET deleted_at=now() WHERE id=$1 RETURNING jsonb_build_object('id',id,'site_id',site_id,'affected_records',1,'deletion_batch_id',gen_random_uuid())$$;
      REVOKE ALL ON FUNCTION trash_record(uuid) FROM PUBLIC; GRANT EXECUTE ON FUNCTION trash_record(uuid) TO authenticated;`);
    // The production owner is postgres. A disposable non-superuser installs the same DDL under its own role.
    expect(sql).not.toMatch(/request\.jwt\.claim|set_config\s*\(/i);
    db.query(`SET ROLE installer;\n${sql.replace('GRANT assistant_record_trash_runtime TO postgres;', 'GRANT assistant_record_trash_runtime TO installer;')}`);
    for (const role of ['anon','service_role']) expect(()=>invoke(site,actor,record,role)).toThrow(/permission denied/);
    expect(()=>invoke(foreign,actor,record)).toThrow(/access denied/);
    expect(()=>invoke(site,other,record)).toThrow(/access denied/);
    expect(()=>invoke(site,actor,record,'authenticated',true)).toThrow(/access denied/);
    for (const id of [protectedId,hidden]) expect(()=>invoke(site,actor,id)).toThrow(/access denied/);
    expect(invoke(site,actor,record)).toContain(record); expect(invoke(site,coOwner,linked)).toContain(linked);
    expect(db.query(`SELECT deleted_at IS NOT NULL FROM records WHERE id='${record}'`)).toBe('t');
    expect(()=>invoke(site,actor,record)).toThrow(/access denied/);
    db.query(`UPDATE records SET deleted_at=NULL; CREATE OR REPLACE FUNCTION trash_record(uuid) RETURNS jsonb LANGUAGE sql AS $$
      DELETE FROM public.records WHERE id=$1 RETURNING '{}'::jsonb $$;`);
    expect(()=>invoke(site,actor,record)).toThrow(/Unconfirmed/); expect(db.query('SELECT count(*) FROM records')).toBe('4');
  } finally {db.stop();}
},30000);
