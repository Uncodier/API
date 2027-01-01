import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { available, isolatedStore } from './postgres-fixture';

const [site,actor,action,legacy]=Array.from({length:4},()=>randomUUID());
const pg=isolatedStore(site,actor);
const sql=(file:string)=>readFileSync(`supabase/migrations/${file}.sql`,'utf8');
const key=()=>randomBytes(32).toString('hex');
const claim=(id:string,digest:string)=>JSON.parse(pg.as(`SELECT public.fixture_claim('${site}','${id}','${digest}')`));

(available?describe:describe.skip)('audio call journal migration',()=>{
  beforeAll(()=>{
    pg.start();
    const old=sql('20261226040000_assistant_resource_audio');
    const media=readFileSync('../market-fit/supabase/migrations/20261210011000_canvas_media_storage.sql','utf8');
    pg.db(`${media.slice(media.indexOf('CREATE FUNCTION canvas_private.is_request_actor'),media.indexOf('-- Serialize publication'))}
      CREATE TABLE canvas_private.live_speech_dispatches(action_id uuid PRIMARY KEY,site_id uuid,
      windows integer,operation_id uuid UNIQUE DEFAULT gen_random_uuid());
      INSERT INTO canvas_private.live_speech_dispatches(action_id,site_id,windows) VALUES('${legacy}','${site}',1);
      CREATE TABLE public.credit_transactions(site_id uuid,transaction_type text,amount numeric,metadata jsonb);
      ${old.slice(old.indexOf('CREATE FUNCTION canvas_private.claim_audio_once'),old.indexOf('NOTIFY pgrst'))}`);
    pg.db(sql('20261231010000_canvas_speech_retry_evidence'));
    pg.db(sql('20261231020000_canvas_audio_tool_calls'));
    // Model the security-definer RPC's role while retaining SET ROLE authenticated.
    pg.db(`CREATE FUNCTION public.fixture_claim(uuid,uuid,text) RETURNS jsonb LANGUAGE sql SECURITY DEFINER
      SET search_path='' AS $$ SELECT canvas_private.claim_audio_once($1,$2,1,$3) $$;
      GRANT CREATE ON SCHEMA public TO screen_turn_runtime;
      ALTER FUNCTION public.fixture_claim(uuid,uuid,text) OWNER TO screen_turn_runtime;
      REVOKE CREATE ON SCHEMA public FROM screen_turn_runtime;`);
  },20000);
  afterAll(()=>pg.stop());
  it('admits a new call, not a replay or a legacy action without call IDs',()=>{
    const first=key(),result=claim(action,first);
    expect(result.claimed).toBe(true);
    expect(claim(action,first)).toMatchObject({error:{code:'tool_call_already_executed'}});
    const second=claim(action,key());
    expect(second.claimed).toBe(true);expect(second.operation_id).not.toBe(result.operation_id);
    expect(claim(randomUUID(),first).claimed).toBe(true);
    expect(claim(legacy,key())).toMatchObject({error:{code:'tool_call_already_executed'}});
    expect(()=>claim(action,'invalid')).toThrow();
    expect(()=>pg.as(`SELECT canvas_private.claim_audio_once('${site}','${action}',1,'${key()}')`)).toThrow();
    expect(pg.db('SELECT count(*) FROM credit_transactions')).toBe('0');
  });
});