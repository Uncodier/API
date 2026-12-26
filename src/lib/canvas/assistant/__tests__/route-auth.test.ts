import {randomBytes,randomUUID} from 'node:crypto';
import {createClient} from '@supabase/supabase-js';
import {POST} from '@/app/api/robots/instance/assistant/screen/route';
import {POST as status} from '@/app/api/robots/instance/assistant/screen/status/route';
import {delegatedStore} from '../store';
import {executionOwner,ownerHash} from '../outcome';
import {parseSubmission} from '../contract';
jest.mock('@supabase/supabase-js',()=>({createClient:jest.fn()}));
const actor=randomUUID(),site=randomUUID(),instance=randomUUID();
const claims=(role:string,sub=actor)=>[randomBytes(12).toString('base64url'),Buffer.from(JSON.stringify({role,sub})).toString('base64url'),randomBytes(32).toString('base64url')].join('.');
const body={site_id:site,request_id:randomUUID(),message:'Private prompt',collection_context:{schema_version:1,screen_key:'canvases'}};
const req=(data:unknown,token?:string,more:Record<string,string>={})=>new Request('https://api.example.invalid/api/robots/instance/assistant/screen',{method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:`Bearer ${token}`}:{ }),...more},body:JSON.stringify(data)});
const auth=jest.fn(),rpc=jest.fn();let config:NodeJS.ProcessEnv;
beforeEach(()=>{
  config={...process.env};process.env.ENCRYPTION_KEY=randomBytes(32).toString('hex');process.env.NEXT_PUBLIC_SUPABASE_URL='https://database.example.invalid';process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY=claims('anon');delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  jest.clearAllMocks();(createClient as jest.Mock).mockImplementation(()=>({auth:{getUser:auth},rpc}));
  auth.mockResolvedValue({data:{user:{id:actor,role:'authenticated',is_anonymous:false}},error:null});
  rpc.mockImplementation((name:string)=>{
    const scope={actor_id:actor,site_id:site,role:'owner',location_restricted:false,blocked_screens:[],canvas_features:{editor:true,assistant:true,media:false}};
    const values:Record<string,unknown>={read_workspace_screen_scope:scope,admit_screen_turn:{instance_id:instance,replayed:true},
      observe_screen_turn:{instance_id:instance,node_id:null,request_id:body.request_id,status:'running',node_run_updated_at:null,screen:'collection',resource_id:site,version:null,read_only:false,receipt:null,
      owner_hash:ownerHash(executionOwner({actor} as any,parseSubmission(body))),fingerprint:parseSubmission(body).fingerprint},
      inspect_screen_turn:{instance_id:instance,node_id:null,fingerprint:parseSubmission(body).fingerprint,receipt:null},canvas_collection:{permissions:{insert:false,update:false}}};
    return {data:values[name],error:null};});
});
afterEach(()=>{process.env=config;});
it('requires the verified bearer alone, rejects API keys, privileged tokens and cookies; no unscoped client initialized',async()=>{
  for(const [token,headers] of [[undefined,{cookie:randomBytes(16).toString('hex')}],[claims('service_role'),{}],[claims('authenticated'),{'x-api-key':randomBytes(32).toString('hex')}]] as const){
    expect((await POST(req(body,token,{...headers} as Record<string,string>))).status).toBe(401);
  }
  expect(createClient).not.toHaveBeenCalled();
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY=claims('service_role');expect((await POST(req(body,claims('authenticated')))).status).toBe(503);
  expect(createClient).not.toHaveBeenCalled();
});
it('revalidates the subject using Auth and does not borrow a user from another identity',async()=>{
  const token=claims('authenticated');const store=await delegatedStore(req(body,token));
  auth.mockResolvedValue({data:{user:{id:randomUUID(),role:'authenticated',is_anonymous:false}}});await expect(store.verify()).rejects.toMatchObject({code:'unauthorized'});
  expect(auth).toHaveBeenCalledWith(token);expect(rpc).not.toHaveBeenCalled();
});
it('rejects invalid selectors, oversized bodies and forged parameters without admission',async()=>{
  const token=claims('authenticated');
  for(const extra of [{instance_node_id:instance},{user_id:actor},{execution_mode:'harness'},{tool_overrides:{}},{screen_context:{}}]){
    expect((await POST(req({...body,...extra},token))).status).toBe(400);
  }
  expect((await POST(req({...body,message:'a'.repeat(97000)},token))).status).toBe(413);expect(rpc).not.toHaveBeenCalled();
});
it('rejects retired editor and collection entry points, preserving read-only status',async()=>{
  const token=claims('authenticated');
  const reference={site_id:site,request_id:body.request_id};
  const editor={...reference,message:body.message,screen_context:{schema_version:1,screen_key:'canvases',
    resource:{kind:'canvas',id:actor,version:1},selection:[],view:{mode:'design'}}};
  for(const input of [body,editor])expect((await POST(req(input,token))).status).toBe(400);
  expect(rpc).not.toHaveBeenCalled();
  const result=await status(req(reference,token)),wire=await result.text();
  expect(result.status).toBe(202);expect(result.headers.get('cache-control')).toContain('no-store');
  expect(JSON.parse(wire)).toEqual({status:'running',success:false,replayed:true,instance_id:instance,request_id:body.request_id,screen_key:'canvases',resource:{kind:'collection',id:site}});
  const dispatched=JSON.stringify(rpc.mock.calls);
  expect(wire+dispatched).not.toContain(token);expect(wire+dispatched).not.toContain(body.message);
  expect(rpc.mock.calls.map(c=>c[0])).toEqual(['observe_screen_turn']);
  const changed=await status(req({...body,message:'Different'},token));expect(changed.status).toBe(400);
});
it('unknown status or denial is NOT evidence of an unexecuted turn',async()=>{
  rpc.mockResolvedValue({data:null,error:{code:'P0002'}});
  const out=await status(req({site_id:site,request_id:body.request_id},claims('authenticated')));expect(out.status).toBe(403);expect((await out.json()).execution_started).toBe(true);
  expect(rpc.mock.calls.every(c=>c[0]!=='admit_screen_turn')).toBe(true);
});
it.each(['completed','running','failed','failed_after_write','unknown'])('uses HTTP 200 only for durable completion (%s), without releasing model text',async phase=>{
  const old=rpc.getMockImplementation()!,token=claims('authenticated');
  rpc.mockImplementation((name,args)=>{
    const response=old(name,args);if(name!=='observe_screen_turn')return response;
    const receipt=phase==='failed_after_write'?{saved:true,changed:true,canvas_id:actor,version:1,editor_path:`/canvas/${actor}?version=1`}:null;
    return {...response,data:{...response.data,status:phase,receipt,answer:body.message,text:body.message}};
  });
  const res=await status(req({site_id:site,request_id:body.request_id},token));
  expect(res.status).toBe(phase==='completed'?200:202);const data=await res.json();expect(data.status).toBe(phase);
  expect(data.success).toBe(phase==='completed');expect(data.text).toBeUndefined();expect(data.answer).toBeUndefined();
  expect(data.receipt?.saved).toBe(phase==='failed_after_write'?true:undefined);
  expect(rpc.mock.calls.map(([name])=>name)).toEqual(['observe_screen_turn']);
});
it('rejects a user-crafted SQL terminal that cannot attest to a host-owned admission',async()=>{
  const old=rpc.getMockImplementation()!;
  rpc.mockImplementation((name,args)=>{const r=old(name,args);return {...r,data:{...r.data,status:'completed',owner_hash:randomBytes(32).toString('hex')}};});
  const res=await status(req({site_id:site,request_id:body.request_id},claims('authenticated')));expect(res.status).toBe(404);
  expect(await res.text()).not.toContain(instance);
});
