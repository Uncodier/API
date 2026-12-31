import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { available, isolatedStore } from './postgres-fixture';

const [site,actor,instance,current,prior,between,op]=Array.from({length:7},()=>randomUUID());
const proof=randomBytes(32).toString('hex'),fingerprint=randomBytes(32).toString('hex');
const pg=isolatedStore(site,actor);
// psql renders SQL NULL as an empty field; PostgREST returns JSON null.
const read=()=>JSON.parse(pg.as(`SELECT coalesce(public.inspect_native_canvas_retry('${site}','${instance}','${current}','${proof}'),'null'::jsonb)`));

(available?describe:describe.skip)('scoped Canvas retry journal',()=>{
  beforeAll(()=>{
    pg.start();
    // Only the admission predicate and the shapes of the two external journals
    // are fixtures. Run the real migration and role grants on the private socket.
    pg.db(`ALTER TABLE instance_logs ADD id uuid DEFAULT gen_random_uuid(), ADD user_id uuid,
      ADD created_at timestamptz DEFAULT now(), ADD parent_log_id uuid, ADD tool_name text, ADD tool_args jsonb;
      CREATE TABLE canvas_private.live_speech_dispatches(site_id uuid,action_id uuid PRIMARY KEY,operation_id uuid);
      CREATE TABLE public.credit_transactions(site_id uuid,transaction_type text,amount numeric,metadata jsonb);
      CREATE FUNCTION screen_turn_private.native_scope(uuid,uuid,uuid,text,boolean) RETURNS jsonb
        LANGUAGE sql AS $$ SELECT jsonb_build_object('assets',auth.uid()='${actor}' AND $1='${site}'
          AND $2='${instance}' AND $3='${current}' AND $4='${proof}' AND NOT $5) $$;`);
    pg.db(readFileSync('supabase/migrations/20261231010000_canvas_speech_retry_evidence.sql','utf8'));
  },20000);
  afterAll(()=>pg.stop());
  beforeEach(()=>{
    pg.db(`TRUNCATE instance_logs,canvas_private.live_speech_dispatches,credit_transactions;
      INSERT INTO instance_logs(site_id,instance_id,id,user_id,log_type,trusted_user_action,details,created_at)
      SELECT '${site}','${instance}',id::uuid,'${actor}','user_action',true,
        '{"prompt_source":"assistant_route","execution_mode":"direct","lead_bulk_user_session":true}'::jsonb || payload::jsonb,
        to_timestamp(n) FROM (VALUES
          (1,'${prior}','{"status":"failed","tool_retry_fingerprint":"${fingerprint}"}'),
          (2,'${between}','{"status":"completed"}'),(3,'${current}','{"status":"running"}')) t(n,id,payload);
      INSERT INTO instance_logs(site_id,instance_id,parent_log_id,log_type,tool_name,tool_args)
        VALUES('${site}','${instance}','${between}','tool_call','tools','{"action":"describe"}'),
              ('${site}','${instance}','${between}','tool_call','read_canvas','{}');`);
  });
  it('crosses a protected read only and returns no private content',async()=>{
    expect(await read()).toEqual({id:prior,fingerprint});
    pg.db(`DELETE FROM instance_logs WHERE id='${between}'`);
    expect(await read()).toEqual({id:prior,fingerprint});
    pg.db(`UPDATE instance_logs SET created_at=now() WHERE id='${prior}'`);
    expect(await read()).toBeNull();
  });
  it.each([`user_id=gen_random_uuid()`, `details=details||'{"status":"paused"}'`,
    `details=details||'{"status":"cancelled"}'`,`details=details||'{"lead_bulk_user_session":false}'`,
    `details=details||'{"status":"failed"}'`])('never skips a barrier: %s',async change=>{
    pg.db(`UPDATE instance_logs SET ${change} WHERE id='${between}'`);
    expect(await read()).toBeNull();
  });
  it('stops at writes, unknown calls or missing read evidence',async()=>{
    for(const action of [`tool_name='write_on_canvas'`,`tool_name='tools',tool_args='{"action":"call"}'`]){
      pg.db(`UPDATE instance_logs SET ${action} WHERE parent_log_id='${between}'`);
      expect(await read()).toBeNull();
    }
    pg.db(`DELETE FROM instance_logs WHERE parent_log_id='${between}'`);
    expect(await read()).toBeNull();
  });
  it('never returns evidence for an unverified or paused failure',async()=>{
    pg.db(`UPDATE instance_logs SET details=details-'tool_retry_fingerprint' WHERE id='${prior}'`);
    expect(await read()).toBeNull();
    pg.db(`UPDATE instance_logs SET details=details||'{"status":"paused","tool_retry_fingerprint":"${fingerprint}"}' WHERE id='${prior}'`);
    expect(await read()).toBeNull();
  });
  it('a claim overrides a proof and only a matching audio debit reports charged',async()=>{
    pg.db(`INSERT INTO canvas_private.live_speech_dispatches VALUES('${site}','${prior}','${op}');
      INSERT INTO credit_transactions VALUES(gen_random_uuid(),'audio_transcription',-1,'{"operation_id":"${op}"}'),
      ('${site}','assistant_tokens',-1,'{"operation_id":"${op}"}');`);
    expect(await read()).toBe('claimed');
    pg.db(`UPDATE instance_logs SET details=details||'{"status":"paused"}' WHERE id='${prior}';
      INSERT INTO credit_transactions VALUES('${site}','audio_transcription',-0.1,'{"operation_id":"${op}"}');`);
    expect(await read()).toBe('charged');
    expect(()=>pg.as(`SELECT canvas_private.audio_retry_fence('${site}','${prior}')`)).toThrow();
    await expect(pg.store(randomUUID()).rpc('inspect_native_canvas_retry',{
      p_site_id:site,p_instance_id:instance,p_action_id:current,p_owner:proof})).rejects.toThrow();
  });
});