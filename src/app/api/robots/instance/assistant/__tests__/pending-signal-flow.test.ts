import { randomBytes, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { start } from 'workflow/api';
import { POST } from '@/app/api/workflow/webhook/route';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { askPostgres } from './helpers/ask-postgres';

// Real SQL triggers, FIFO acquisition, webhook, actor/claim checks and action
// insertion. Substitute the network transports, not the queue or the consumer.
jest.mock('@/lib/database/supabase-client',()=>({supabaseAdmin:{}}));
jest.mock('@/lib/security/request-rate-limit',()=>({isInternalServiceRequest:()=>true}));
jest.mock('@/lib/security/tool-request-principal',()=>({canToolPrincipalAccessSite:async()=>true}));
jest.mock('@/lib/services/workflow-service',()=>({WorkflowService:{}}));
jest.mock('@/lib/services/workflow-robot/dispatch',()=>({fireWorkflowDispatch:jest.fn()}));
jest.mock('workflow/api',()=>({start:jest.fn()}));
jest.mock('../workflow',()=>({runAssistantWorkflow:jest.fn()}));
jest.mock('../execution-routing',()=>({admitAssistantRouting:async(siteId:string)=>({siteId,payer:'platform'})}));

it('A8: trigger → webhook → workflow in FIFO order without cron; an ambiguous start stays claimed', async () => {
  const db=askPostgres(), original=process.env;
  try {
    process.env={...original,NODE_ENV:'production',VERCEL_ENV:'production',ASSISTANT_LIVE_FEATURES:'pending'};
    const [site,user,instance,first,second]=Array.from({length:5},()=>randomUUID());
    db.query(`INSERT INTO sites VALUES ('${site}','${user}');
      INSERT INTO remote_instances(id,site_id,user_id,status) VALUES ('${instance}','${site}','${user}','running');
      CREATE TABLE instance_pending_work(id uuid PRIMARY KEY,instance_id uuid,site_id uuid,user_id uuid,message text,
        status text DEFAULT 'pending',actor_verified boolean DEFAULT true,created_at timestamptz,claimed_at timestamptz,sent_at timestamptz);
      CREATE SCHEMA net; CREATE SCHEMA vault;
      CREATE TABLE vault.decrypted_secrets(name text,decrypted_secret text);
      INSERT INTO vault.decrypted_secrets VALUES ('workflow_webhook_url','https://example.invalid/api/workflow/webhook'),
        ('workflow_webhook_api_key','${randomBytes(32).toString('hex')}');
      CREATE TABLE net.events(seq serial,body jsonb);
      CREATE FUNCTION net.http_post(url text,body jsonb,params jsonb,headers jsonb,timeout_milliseconds integer)
        RETURNS bigint LANGUAGE plpgsql AS $$ BEGIN INSERT INTO net.events(body) VALUES ($2); RETURN 1; END $$;`);
    db.migrate('20260921183000_load_ready_pending_work.sql');
    db.migrate('20261224002000_pending_work_signals.sql');
    const rpc=jest.fn(async(name:string,params:unknown)=>{
      expect(name).toBe('claim_ready_pending_work');
      expect(params).toEqual({p_site:site,p_instance:instance,p_limit:1});
      const rows=db.query(`SET ROLE service_role; SELECT coalesce(json_agg(w),'[]') FROM claim_ready_pending_work('${site}','${instance}',1) w`).replace(/^SET\n/,'');
      return {data:JSON.parse(rows),error:null};
    });
    Object.assign(supabaseAdmin,{rpc,from:db.from});
    db.query(`INSERT INTO assistant_queue_private.rehearsal VALUES (true);
      INSERT INTO instance_pending_work(id,instance_id,site_id,user_id,message,created_at) VALUES
        ('${first}','${instance}','${site}','${user}','First','2026-12-01'),
        ('${second}','${instance}','${site}','${user}','Second','2026-12-02');`);
    const signal=()=>db.query('SELECT body FROM net.events ORDER BY seq DESC LIMIT 1');
    const deliver=async(body:string)=>{
      const response=await POST(new NextRequest('https://example.invalid/api/workflow/webhook',{method:'POST',body}));
      if(response.status===503) await Promise.all(rpc.mock.results.map(call=>call.value));
      expect(response.status).toBe(202);
    };
    const enqueue=signal();
    await Promise.all([deliver(enqueue),deliver(enqueue)]);
    expect(start).toHaveBeenCalledTimes(1);
    expect(db.query(`SELECT status FROM instance_pending_work WHERE id='${first}'`)).toBe('sent');
    await deliver(signal()); // completed admission, action still running
    expect(start).toHaveBeenCalledTimes(1);
    db.query(`UPDATE instance_logs SET details=details||'{"status":"completed"}' WHERE id='${first}'`);
    const release=signal();
    expect(release).not.toBe(enqueue);
    jest.mocked(start).mockRejectedValueOnce(new Error('Acknowledgement lost'));
    await deliver(release);
    await deliver(release);
    expect(jest.mocked(start).mock.calls.map(([,args])=>(args as any[])[13].userMessageLogId)).toEqual([first,second]);
    expect(db.query(`SELECT status FROM instance_pending_work WHERE id='${second}'`)).toBe('claimed');
    expect(db.query('SELECT count(*) FROM instance_logs WHERE trusted_user_action')).toBe('2');
    expect(rpc).toHaveBeenCalledTimes(5);
  } finally {process.env=original;db.stop();}
},20000);