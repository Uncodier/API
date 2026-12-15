import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import path from 'node:path';
import {dbResult} from '../contract';
import type {ScreenStore} from '../store';

// No URL or credentials. Only a new private Unix-socket cluster can be reached.
const binaries=process.env.SCREEN_TEST_PG_BIN??'/opt/homebrew/opt/postgresql@17/bin';
export const available=['initdb','psql','pg_ctl'].every(f=>existsSync(path.join(binaries,f)));
export function isolatedStore(site:string,actor:string) {
  let dir='';const env:NodeJS.ProcessEnv={NODE_ENV:'test',LANG:'C',LC_ALL:'C',PGCONNECT_TIMEOUT:'3'};
  const run=(bin:string,args:string[],input?:string)=>execFileSync(path.join(binaries,bin),args,{env,encoding:'utf8',input,stdio:'pipe',timeout:15000}).trim();
  const db=(q:string)=>{if(!dir)throw Error();return run('psql',['-h',dir,'-p','56512','-U','postgres','-d','postgres','-XqAtw','-v','ON_ERROR_STOP=1'],q);};
  const web=(name:string)=>readFileSync(path.resolve('../market-fit/supabase/migrations',name),'utf8');
  const literal=(v:unknown):string=>v===null?'NULL':typeof v==='boolean'||typeof v==='number'?String(v):`'${(typeof v==='string'?v:JSON.stringify(v)).replaceAll("'","''")}'`;
  const as=(q:string,uid=actor)=>db(`SET ROLE authenticated;SET request.jwt.claims='${JSON.stringify({sub:uid,role:'authenticated',is_anonymous:false})}';${q}`);
  const localMigration=readFileSync('supabase/migrations/20261210013000_screen_assistant_admission.sql','utf8');
  return {db,as,start(){dir=mkdtempSync('/tmp/screen-turn-');run('initdb',['-D',dir+'/data','-U','postgres','-A','trust','--encoding=UTF8','--no-locale']);
    run('pg_ctl',['-D',dir+'/data','-l',dir+'/pg.log','-o',`-c listen_addresses='' -k ${dir} -p 56512`,'-w','start']);
    db(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role BYPASSRLS;CREATE SCHEMA auth;
      CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$SELECT current_setting('request.jwt.claims',true)::jsonb$$;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT (auth.jwt()->>'sub')::uuid$$;
      CREATE TABLE sites(id uuid PRIMARY KEY,user_id uuid,archived_at timestamptz);
      CREATE TABLE site_members(id uuid PRIMARY KEY,site_id uuid,user_id uuid,status text,role text,blocked_screens text[],license_suspended boolean,restrict_to_assigned_only boolean);
      CREATE FUNCTION current_user_site_role(s uuid) RETURNS text LANGUAGE sql STABLE AS $$SELECT CASE WHEN EXISTS(SELECT FROM public.sites WHERE id=s AND user_id=auth.uid()) THEN 'owner' ELSE (SELECT role FROM public.site_members WHERE site_id=s AND user_id=auth.uid() AND status='active') END$$;
      CREATE FUNCTION user_can(s uuid,a text) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT a='select' OR public.current_user_site_role(s)='owner' $$;
      CREATE FUNCTION site_member_has_effective_license(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
      CREATE FUNCTION current_user_has_site_location_restrictions(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
      CREATE FUNCTION current_user_has_location_restrictions() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
      CREATE FUNCTION instance_row_access(s uuid,u uuid,c uuid) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT public.current_user_site_role(s) IS NOT NULL AND
        (public.current_user_site_role(s)='owner' OR auth.uid() IN (u,c) OR EXISTS(SELECT FROM public.site_members WHERE site_id=s AND user_id=auth.uid() AND NOT restrict_to_assigned_only)) $$;
      CREATE TABLE assets(id uuid PRIMARY KEY,site_id uuid,name text,file_type text);
      CREATE TABLE remote_instances(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),site_id uuid,user_id uuid,created_by uuid,name text,instance_type text,status text,is_archived boolean DEFAULT false,timeout_hours integer);
      CREATE TABLE instance_logs(site_id uuid,instance_id uuid,log_type text,trusted_user_action boolean,details jsonb);
      CREATE TABLE instance_nodes(id uuid PRIMARY KEY,site_id uuid,instance_id uuid,type text,settings jsonb,updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),status text DEFAULT 'pending',result jsonb DEFAULT '{}',prompt jsonb DEFAULT '{}');
      GRANT USAGE ON SCHEMA auth TO authenticated;GRANT SELECT ON ALL TABLES IN SCHEMA public TO authenticated;
      GRANT INSERT,UPDATE ON remote_instances,instance_nodes TO authenticated;
      INSERT INTO sites VALUES('${site}','${actor}',NULL);
      ALTER TABLE remote_instances ENABLE ROW LEVEL SECURITY;CREATE POLICY fixture_instances ON remote_instances TO authenticated USING(current_user_site_role(site_id) IS NOT NULL) WITH CHECK(user_id=auth.uid() AND user_can(site_id,'insert'));
      ALTER TABLE instance_nodes ENABLE ROW LEVEL SECURITY;CREATE POLICY fixture_nodes ON instance_nodes TO authenticated USING(current_user_site_role(site_id) IS NOT NULL);
      ALTER TABLE assets ENABLE ROW LEVEL SECURITY;CREATE POLICY fixture_assets ON assets TO authenticated USING(current_user_site_role(site_id) IS NOT NULL);`);
    for(const file of ['20261123233000_workspace_screen_scope.sql','20261210010000_canvas_storage.sql','20261210010100_canvas_reads.sql','20261210010200_canvas_inputs.sql','20261210010300_canvas_commands.sql','20261210012000_canvas_workspace_scope.sql'])db(web(file));
    db(localMigration);
    db(web('20261210023000_canvas_assistant_navigation_scope.sql'));
    db(`INSERT INTO canvas_site_features VALUES('${site}',true,true,false)`);
  },stop(){if(dir){try{run('pg_ctl',['-D',dir+'/data','-m','immediate','-w','stop']);} finally {rmSync(dir,{recursive:true,force:true});dir='';}}},
  store(uid=actor):ScreenStore {return {actor:uid,verify:async()=>{},rpc:async(name,args)=>{
    if(!/^[a-z_]+$/.test(name) || Object.keys(args).some(k=>!/^p_[a-z_]+$/.test(k))) throw Error();
    return dbResult(JSON.parse(as(`SELECT to_jsonb(public.${name}(${Object.entries(args).map(([k,v])=>`${k}=>${k==='p_asset_refs' && Array.isArray(v)?`ARRAY[${v.map(literal).join(',')}]::uuid[]`:literal(v)}`).join(',')}))`,uid)));},
    visibleCanvases:async(s,ids)=>Number(as(`SELECT count(*) FROM canvases WHERE site_id=${literal(s)} AND archived_at IS NULL AND id IN (${ids.map(literal).join(',')})`,uid))===ids.length,
    assets:async(s,ids)=>{const data=JSON.parse(as(`SELECT coalesce(jsonb_agg(to_jsonb(t)),'[]') FROM (SELECT id,name,file_type FROM assets WHERE site_id=${literal(s)} AND id IN (${ids.map(literal).join(',')})) t`,uid));
      if(data.length!==ids.length) throw Error('Asset unavailable');return data;}};}};
}
