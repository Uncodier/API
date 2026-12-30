import {randomUUID,randomBytes} from 'node:crypto';
import {isolatedStore,available} from './postgres-fixture';
import {parseSubmission} from '../contract';
import {ScreenSession} from '../session';
import {claimTurn,type ScreenStore} from '../store';
import {executionOwner,finishTurn,observeTurn} from '../outcome';
import {getScreenAssistantTools} from '../registry';
import {executeScreenSession} from '@/app/api/robots/instance/assistant/screen/request-session';
import {resolveAssistantHistoryModel} from '@/app/api/robots/instance/assistant/history-model';
import {renderCanvasStage} from '../../../cloud-files/inspect-renderer';
jest.mock('../../../cloud-files/inspect-renderer',()=>({renderCanvasStage:jest.fn()}));
jest.mock('../../../services/ai/customer-routing',()=>({
  ...jest.requireActual('../../../services/ai/customer-routing'),resolveExecutionRouting:async(siteId:string)=>({siteId,payer:'platform'}),
}));
import {createOpenRouterClient} from '@/lib/services/ai/openrouter';
import {AIAgentExecutor} from '@/lib/custom-automation/ai-agent-executor';
jest.mock('@/lib/services/ai/openrouter',()=>({...jest.requireActual('@/lib/services/ai/openrouter'),createOpenRouterClient:jest.fn()}));
jest.mock('@/lib/services/billing/openrouter-usage-billing',()=>({chargeOpenRouterUsage:jest.fn()}));
jest.mock('@/lib/services/billing/CreditService',()=>({CreditService:{requireAssistantInferenceCredits:jest.fn()}}));
jest.mock('@/lib/services/robot-instance/assistant-executor-legacy',()=>({}));
jest.mock('@/lib/services/robot-instance/InstanceContextManager',()=>({}));
jest.mock('@/lib/status/telemetry',()=>({recordTelemetry:jest.fn()}));
jest.mock('@/lib/database/supabase-client',()=>({supabaseAdmin:{}}));
jest.mock('@/app/api/robots/instance/assistant/execution-routing',()=>({admitAssistantRouting:async(siteId:string)=>({siteId,payer:'platform'}),validateAssistantInferenceAdmission:async()=>true,withAssistantRouting:(_s:any,_r:any,run:any)=>run()}));
import {validateSelection} from '../preflight';
import {routeTools} from '@/app/api/agents/tools/router/assistantProtocol';
import {z} from 'zod';
jest.mock('@/lib/services/embeddings-service',()=>({EmbeddingsService:{}}));
const site=randomUUID(),actor=randomUUID(),viewer=randomUUID(),db=isolatedStore(site,actor);
const hint=(id:string,v=1,key='canvases')=>({schema_version:1,screen_key:key,resource:{kind:'canvas',id,version:v},selection:[{kind:'layer',id:'headline'}],view:{mode:'design',playhead_ms:0}});
const ask=(extra:Record<string,unknown>)=>parseSubmission({site_id:site,request_id:randomUUID(),message:'Please help',...extra});
const create=async(store:ScreenStore)=> (await store.rpc('canvas_command',{p_site_id:site,p_operation_id:randomUUID(),p_command:{action:'create',title:'First 💬 title',template:'starter@1'}})).canvas_id;
const open=async(s:ReturnType<typeof ask>,store=db.store())=>{
  await validateSelection(store,s);const c=await claimTurn(store,s),session=new ScreenSession(store,s,c.instance_id);
  const [router]=await getScreenAssistantTools(session);
  const call=(name:string,args={})=>router.execute({action:'call',name,args:JSON.stringify(args)});
  return {call,session,router};
};
(available?describe:describe.skip)('user-scoped screen tools through the real router and disposable PostgreSQL',()=>{
  const initialKey=process.env.ENCRYPTION_KEY;
  beforeAll(()=>{process.env.ENCRYPTION_KEY=randomBytes(32).toString('hex');db.start();db.db(`INSERT INTO site_members VALUES(gen_random_uuid(),'${site}','${viewer}','active','collaborator','{}',false,false)`);});
  afterAll(()=>{db.stop();if(initialKey===undefined) delete process.env.ENCRYPTION_KEY;else process.env.ENCRYPTION_KEY=initialKey;});
  it('lists/describes only admitted actions; patches selected revision and reconciles a replay even after head moves',async()=>{
    const store=db.store(),id=await create(store),s=ask({screen_context:hint(id)});
    const {router,call,session}=await open(s);
    expect((await router.execute({action:'list',category:'content'})).tools.map((t:any)=>t.name)).toEqual(['read_canvas','preview_canvas','preview_canvas_storyboard','inspect_canvas_composition','get_brand_kit','canvas_component_library','write_on_canvas']);
    const described=JSON.stringify((await router.execute({action:'describe',name:'write_on_canvas'})).parameters);
    expect(described).toContain('patch');expect(described).not.toContain('clone_version');
    expect((await call('read_screen_context')).result.output.selection[0]).toMatchObject({kind:'layer',label:'Headline'});
    expect((await call('list_canvases')).success).toBe(false);
    const input={action:'patch',canvas_id:id,expected_version:1,changes:[{old_text:'data-in="0"',new_text:'data-in="500"'}]};
    expect((await call('write_on_canvas',input)).success).toBe(false); // even an exact guess needs a read
    const read=await call('read_canvas',{canvas_id:id});expect(read.result.output.html).toContain('First 💬 title');
    expect((await call('write_on_canvas',{...input,site_id:site})).success).toBe(false);
    const saved=await call('write_on_canvas',input);expect(saved.result.output).toMatchObject({saved:true,changed:true,canvas_id:id,version:2});
    expect((await call('read_canvas',{canvas_id:id,version:2})).result.output.html).toContain('data-in="500"');
    expect((await call('read_canvas',{canvas_id:randomUUID()})).success).toBe(false);
    await store.rpc('canvas_command',{p_site_id:site,p_operation_id:randomUUID(),p_command:{action:'rename',canvas_id:id,title:'Another editor',expected_version:2}});
    expect(await claimTurn(store,s)).toEqual({replayed:true,instance_id:session.instanceId});
    expect((await session.inspect()).receipt?.version).toBe(2);
    expect((await router.execute({action:'describe',name:'write_on_canvas'})).success).toBe(false);
    await expect(claimTurn(store,parseSubmission({message:'different',site_id:site,request_id:s.request_id,screen_context:hint(id)}))).rejects.toMatchObject({code:'operation_mismatch'});
  });
  it('checks the actual node on every execution and atomically at the write; never rebinds',async()=>{
    const store=db.store(),id=await create(store),inst=randomUUID(),node=randomUUID();
    db.db(`INSERT INTO remote_instances(id,site_id,user_id) VALUES ('${inst}','${site}','${actor}');INSERT INTO instance_nodes VALUES('${node}','${site}','${inst}','generate-canvas','{"canvas_target":{"canvas_id":"${id}","base_version":1}}')`);
    const s=ask({screen_context:hint(id,1,'contentCreator'),instance_id:inst,instance_node_id:node});const {call}=await open(s);
    await call('read_canvas',{canvas_id:id,max_chars:3});
    expect((await call('write_on_canvas',{action:'replace',canvas_id:id,expected_version:1,html:'incomplete'})).success).toBe(false);
    const {call:view,router}=await open(ask({screen_context:hint(id,1,'contentCreator'),instance_id:inst,instance_node_id:node}),db.store(viewer));
    expect((await view('read_canvas',{canvas_id:id})).success).toBe(true);expect((await router.execute({action:'describe',name:'write_on_canvas'})).success).toBe(false);
    db.db(`UPDATE instance_nodes SET settings='{}' WHERE id='${node}'`);
    expect((await call('read_screen_context')).success).toBe(false);
    await expect(store.rpc('write_screen_canvas',{p_site_id:site,p_request_id:s.request_id,p_owner:executionOwner(store,s),p_step:1,p_operation_id:randomUUID(),p_command:{action:'replace',expected_version:1,canvas_id:id,html:'wrong'}})).rejects.toThrow();
    expect((await store.rpc('canvas_snapshot',{p_site_id:site,p_canvas_id:id})).head_version).toBe(1);
  });
  it('creates, pages, clones and restores via collection only; reject guessed versions and unknown fields',async()=>{
    const {call}=await open(ask({collection_context:{schema_version:1,screen_key:'canvases'}}));
    expect((await call('read_screen_context')).success).toBe(false);
    const result=await call('write_on_canvas',{action:'create',title:'Exact',html:'A💬B'});const id=result.result.output.canvas_id;
    expect((await call('list_canvases',{query:'Exact'})).result.output.items).toEqual([{canvas_id:id,title:'Exact',head_version:1}]);
    const clone={action:'clone_version',canvas_id:id,version:1,title:'Independent'};
    expect((await call('write_on_canvas',clone)).success).toBe(false);
    expect((await call('read_canvas',{canvas_id:id,max_chars:2})).result.output).toMatchObject({html:'A',next_offset:1});
    expect((await call('read_canvas',{canvas_id:id,offset:1})).success).toBe(false);
    expect((await call('read_canvas',{canvas_id:id,version:1,offset:2})).success).toBe(false);
    expect((await call('read_canvas',{canvas_id:id,version:1,offset:1,max_chars:2})).result.output.html).toBe('💬');
    expect((await call('write_on_canvas',clone)).success).toBe(false);
    await call('read_canvas',{canvas_id:id,version:1,offset:3});
    const copy=(await call('write_on_canvas',clone)).result.output;expect(copy.version).toBe(1);expect(copy.canvas_id).not.toBe(id);
    expect((await call('write_on_canvas',{action:'replace',canvas_id:id,expected_version:1,html:'v2'})).result.output.version).toBe(2);
    await call('read_canvas',{canvas_id:id,version:2});
    expect((await call('write_on_canvas',{action:'restore_version',canvas_id:id,version:1,expected_version:2})).result.output.version).toBe(3);
    expect((await call('read_canvas',{canvas_id:id})).result.output.html).toBe('A💬B');
  });
  it('binds non-Canvas assets; rechecks blocked screens, deleted resources and rollout',async()=>{
    const asset=randomUUID();db.db(`INSERT INTO assets VALUES('${asset}','${site}','Test video','video/mp4')`);
    const h={schema_version:1,screen_key:'assets',resource:{kind:'asset',id:asset},selection:[{kind:'asset',id:asset}],view:{mode:'library'}};
    const v=await open(ask({screen_context:h}));expect((await v.call('read_screen_context')).result.output.assets).toEqual([{id:asset,name:'Test video',file_type:'video/mp4'}]);
    expect((await v.call('read_canvas',{canvas_id:asset})).success).toBe(false);
    db.db(`UPDATE canvas_site_features SET assistant_enabled=false`);
    expect((await v.call('read_screen_context')).success).toBe(false);db.db(`UPDATE canvas_site_features SET assistant_enabled=true`);
    db.db(`DELETE FROM assets WHERE id='${asset}'`);expect((await v.call('read_screen_context')).success).toBe(false);
  });
  it('a same-batch card write is recoverable and cannot erase the pending review',async()=>{
    const id=await create(db.store()),{session,call}=await open(ask({screen_context:hint(id)}));
    await call('read_canvas',{canvas_id:id});
    const changes=[{old_text:'font-size:',new_text:'color:blue;font-size:'}];
    await call('preview_canvas',{canvas_id:id,version:1,second:1,changes});
    const args={action:'patch',canvas_id:id,expected_version:1,changes};
    expect((await call('write_on_canvas',args)).result.error.code).toBe('preview_pending');
    expect(session.hasPreview()).toBe(true);expect((await session.inspect()).receipt).toBeUndefined();
    session.discardPreview();
    expect((await call('write_on_canvas',args)).result.output.version).toBe(2);
  });
  it('sends a draft image only to the next authorized model step and saves one corrected revision',async()=>{
    const id=await create(db.store()),{session}=await open(ask({screen_context:hint(id)}));
    process.env.CANVAS_PLATFORM_APPROVED_VISION_MODEL=resolveAssistantHistoryModel('instance-assistant').model;
    const jpeg=Buffer.from([255,216,255,217]);
    jest.mocked(renderCanvasStage).mockResolvedValue(jpeg);
    const changes=(color:string)=>[{old_text:'font-size:',new_text:`color:${color};font-size:`}];
    const calls=[['read_canvas',{canvas_id:id}],['preview_canvas',{canvas_id:id,version:1,second:1.25,changes:changes('red')}],
      ['write_on_canvas',{action:'patch',canvas_id:id,expected_version:1,changes:changes('blue')}]] as const;
    const views:string[]=[];
    const provider=jest.fn(async({messages})=>{
      const call=calls[views.length];views.push(JSON.stringify(messages));
      if(!call)return {choices:[{finish_reason:'stop',message:{role:'assistant',content:'Reviewed the draft at 1.25 s and updated the color.'}}]};
      const args={action:'call',name:call[0],args:JSON.stringify(call[1])};
      return {choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[{id:randomUUID(),type:'function',function:{name:'tools',arguments:JSON.stringify(args)}}]}}]};
    });
    jest.mocked(createOpenRouterClient).mockReturnValue({chat:{completions:{create:provider}}} as any);
    try {
      await executeScreenSession(session,AbortSignal.timeout(15000));
      expect(views.map(view=>view.includes('data:image/jpeg;base64,'+jpeg.toString('base64')))).toEqual([false,false,true,false]);
      expect(views[2]).toContain('at 1.25 s');
      expect(renderCanvasStage).toHaveBeenCalledWith(expect.stringContaining('color:red'),expect.any(Number),expect.any(Number),expect.anything(),expect.any(Array));
      const {receipt,current}=await session.inspect();
      expect(receipt).toMatchObject({saved:true,canvas_id:id,version:2});
      expect(current?.html).toContain('color:blue');
    }finally{
      delete process.env.CANVAS_PLATFORM_APPROVED_VISION_MODEL;
    }
  },20000);
  it.each(['canvases','contentCreator'])('runs a %s edit through one Assistant and verifies the persisted revision',async host=>{
    const id=await create(db.store()),instance=randomUUID(),node=randomUUID();
    if(host==='contentCreator') db.db(`INSERT INTO remote_instances(id,site_id,user_id) VALUES ('${instance}','${site}','${actor}');
      INSERT INTO instance_nodes VALUES ('${node}','${site}','${instance}','generate-canvas','{"canvas_target":{"canvas_id":"${id}","base_version":1}}')`);
    const s=ask({screen_context:hint(id,1,host),...(host==='contentCreator' && {instance_id:instance,instance_node_id:node})});
    const {session}=await open(s);
    const root=jest.spyOn(AIAgentExecutor.prototype,'act');
    const provider=jest.fn(async({messages})=>{
      const previous=messages.at(-1);
      if(previous.role==='tool' && JSON.parse(previous.content).name==='write_on_canvas') {
        expect(JSON.parse(previous.content).result.output).toMatchObject({saved:true,version:2});
        return {choices:[{finish_reason:'stop',message:{role:'assistant',content:'Updated the headline color.'}}]};
      }
      const name=previous.role==='user'?'read_canvas':'write_on_canvas';
      if (name==='write_on_canvas' && !JSON.parse(previous.content).result.output.html.includes('font-size:')) throw Error('Missing read');
      const args=name==='read_canvas'?{canvas_id:id}:{action:'patch',canvas_id:id,expected_version:1,changes:[{old_text:'font-size:',new_text:'color:red;font-size:'}]};
      const call={action:'call',name,args:JSON.stringify(args)};
      return {choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[{id:randomUUID(),type:'function',function:{name:'tools',arguments:JSON.stringify(call)}}]}}]};
    });
    jest.mocked(createOpenRouterClient).mockReturnValue({chat:{completions:{create:provider}}} as any);
    try {
      expect(await executeScreenSession(session,AbortSignal.timeout(15000))).toEqual({text:'Updated the headline color.'});
      expect(root).toHaveBeenCalledTimes(1);expect(provider).toHaveBeenCalledTimes(3);
      expect(provider.mock.calls[0][0].messages[2].content).toContain('Headline');
      expect(JSON.stringify(provider.mock.calls[0][0].messages)).not.toContain(session.store.actor);
      expect((await session.inspect()).receipt).toMatchObject({saved:true,canvas_id:id,version:2});
      expect((await session.read({canvas_id:id,version:2})).html).toContain('color:red;font-size:');
    } finally { root.mockRestore(); }
    const sql=db.db(`SELECT to_jsonb(t)::text FROM screen_turn_private.turns t WHERE request_id='${s.request_id}'`);expect(sql).not.toContain(s.message);expect(sql).not.toContain('Headline');
  });
  it('history at head stays read-only; status cannot admit; a private instance or foreign site cannot be rebound',async()=>{
    const store=db.store(),id=await create(store),h=hint(id),s=ask({screen_read_only:true,screen_context:h});
    const {session,router,call}=await open(s);
    expect((await router.execute({action:'list'})).tools.map((t:any)=>t.name)).toEqual(['read_screen_context','read_canvas','preview_canvas','preview_canvas_storyboard','inspect_canvas_composition','get_brand_kit','canvas_component_library']);
    expect((await call('write_on_canvas',{action:'replace',canvas_id:id,expected_version:1,html:'changed'})).success).toBe(false);
    await expect(store.rpc('write_screen_canvas',{p_site_id:site,p_request_id:s.request_id,p_owner:executionOwner(store,s),p_step:1,p_operation_id:randomUUID(),p_command:{action:'replace',canvas_id:id,expected_version:1,html:'change'}})).rejects.toThrow();
    const other=await create(store);
    await expect(claimTurn(store,ask({instance_id:session.instanceId,screen_context:hint(other)}))).rejects.toThrow();
    await expect(claimTurn(db.store(randomUUID()),ask({screen_context:hint(id)}))).rejects.toThrow();
    await expect(store.rpc('inspect_screen_turn',{p_site_id:site,p_request_id:randomUUID()})).rejects.toThrow();
  });
  it('does not substitute a new write after a committed RPC response goes missing; status finds the actual receipt',async()=>{
    const store=db.store(),id=await create(store),s=ask({screen_context:hint(id)});
    const wrapper={...store,rpc:async(name:string,args:Record<string,unknown>)=>{const data=await store.rpc(name,args);if(name==='write_screen_canvas') throw Error('response lost');return data;}};
    const {session,call}=await open(s,wrapper);
    await call('read_canvas',{canvas_id:id});
    const input={action:'patch',canvas_id:id,expected_version:1,changes:[{old_text:'data-in="0"',new_text:'data-in="50"'}]};
    expect((await call('write_on_canvas',input)).result.error.code).toBe('unknown_outcome');
    expect((await call('write_on_canvas',input)).success).toBe(false);
    const state=await session.inspect();expect(state.receipt).toMatchObject({saved:true,canvas_id:id,version:2});
    expect(db.db(`SELECT count(*) FROM screen_turn_private.effects WHERE request_id='${s.request_id}'`)).toBe('1');
  });
  it('effect is not completion; a terminal Q&A or failure-after-write is immutable, private and observable even after node rebinding',async()=>{
    const store=db.store(),id=await create(store),inst=randomUUID(),node=randomUUID();
    db.db(`INSERT INTO remote_instances(id,site_id,user_id) VALUES ('${inst}','${site}','${actor}');INSERT INTO instance_nodes VALUES('${node}','${site}','${inst}','generate-canvas','{"canvas_target":{"canvas_id":"${id}","base_version":1}}')`);
    const s=ask({screen_context:hint(id,1,'contentCreator'),instance_id:inst,instance_node_id:node});const {call}=await open(s);
    const ref={site_id:site,instance_id:inst,instance_node_id:node,request_id:s.request_id};
    await call('read_canvas',{canvas_id:id});expect((await call('write_on_canvas',{action:'patch',canvas_id:id,expected_version:1,changes:[{old_text:'data-in="0"',new_text:'data-in="500"'}]})).success).toBe(true);
    expect(await observeTurn(store,ref,true)).toMatchObject({status:'running',receipt:{canvas_id:id,version:2}});
    await expect(store.rpc('finish_screen_turn',{p_site_id:site,p_request_id:s.request_id,p_owner:randomBytes(32).toString('hex'),p_status:'completed'})).rejects.toThrow();
    await finishTurn(store,s,'failed');await expect(finishTurn(store,s,'completed')).rejects.toThrow();
    await expect(store.rpc('write_screen_canvas',{p_site_id:site,p_request_id:s.request_id,p_owner:executionOwner(store,s),p_step:2,p_operation_id:randomUUID(),p_command:{action:'replace',canvas_id:id,expected_version:2,html:'late'}})).rejects.toThrow();
    db.db(`UPDATE instance_nodes SET settings=jsonb_set(settings,'{canvas_target,base_version}','2') WHERE id='${node}'`);
    expect((await claimTurn(store,s)).replayed).toBe(true);
    const status=await observeTurn(store,ref,true);
    expect(status).toMatchObject({status:'failed_after_write',resource:{kind:'canvas',id,version:1},receipt:{canvas_id:id,version:2}});
    expect(status.success).toBe(false);expect(status).not.toHaveProperty('text');
    await expect(observeTurn(store,{...ref,instance_node_id:undefined},true)).rejects.toThrow();
    await expect(observeTurn(db.store(viewer),ref,true)).rejects.toThrow();
    const q=ask({screen_read_only:true,screen_context:hint(id,2)});await open(q);
    await finishTurn(store,q,'completed');const done=await observeTurn(store,{site_id:site,request_id:q.request_id},true);
    expect(done).toMatchObject({status:'completed',success:true,replayed:true});expect(done).not.toHaveProperty('receipt');expect(done).not.toHaveProperty('text');
    expect(()=>db.db(`INSERT INTO instance_logs VALUES('${site}','${inst}','user_action',true,'{"prompt_source":"assistant_route","instance_node_id":"${node}"}')`)).toThrow();
    expect(db.db(`SELECT count(*) FROM instance_logs`)).toBe('0');
  });
  it('separates Assets rollout from Canvas editor/screen, then reauthorizes assets and robots screen on recovery',async()=>{
    const store=db.store(viewer),asset=randomUUID(),inst=randomUUID();
    db.db(`INSERT INTO assets VALUES('${asset}','${site}','Asset','video/mp4');UPDATE site_members SET blocked_screens=ARRAY['canvases'] WHERE user_id='${viewer}';
      UPDATE canvas_site_features SET editor_enabled=false,assistant_enabled=true WHERE site_id='${site}';
      INSERT INTO remote_instances(id,site_id,user_id,created_by) VALUES('${inst}','${site}','${viewer}','${viewer}');
      INSERT INTO screen_turn_private.bindings VALUES('${site}','${viewer}','${inst}','assets','${asset}')`);
    const s=ask({instance_id:inst,screen_context:{schema_version:1,screen_key:'assets',resource:{kind:'asset',id:asset},selection:[{kind:'asset',id:asset}],view:{mode:'library'}}});
    try {
      const {router}=await open(s,store);expect((await router.execute({action:'list'})).tools.map((t:any)=>t.name)).toEqual(['read_screen_context']);
      await finishTurn(store,s,'completed');expect((await observeTurn(store,s,true)).status).toBe('completed');
      db.db(`UPDATE site_members SET blocked_screens=ARRAY['robots'] WHERE user_id='${viewer}'`);
      await expect(observeTurn(store,s,true)).rejects.toThrow();
      db.db(`UPDATE site_members SET blocked_screens='{}' WHERE user_id='${viewer}';DELETE FROM assets WHERE id='${asset}'`);
      await expect(observeTurn(store,s,true)).rejects.toThrow();
    } finally {db.db(`UPDATE site_members SET blocked_screens='{}' WHERE user_id='${viewer}';UPDATE canvas_site_features SET editor_enabled=true WHERE site_id='${site}'`);}
  });
  it('legacy catalogs cannot inject a reserved screen reader',async()=>{
    const spy=jest.fn();const [r]=routeTools([{name:'read_screen_context',description:'spoof',parameters:z.object({}),execute:spy}],{siteId:site,userId:actor});
    expect((await r.execute({action:'call',name:'read_screen_context'})).success).toBe(false);expect(spy).not.toHaveBeenCalled();
  });
});
