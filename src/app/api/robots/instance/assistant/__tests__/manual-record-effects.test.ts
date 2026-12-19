import { randomUUID } from 'node:crypto';
import { recordTool } from '@/app/api/agents/tools/record/assistantProtocol';
import * as screenAccess from '@/app/api/agents/tools/router/screen-access';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { EmbeddingsService } from '@/lib/services/embeddings-service';
import { fireWorkflowDispatch } from '@/lib/services/workflow-robot/dispatch';
import { harness } from './helpers/plan-exhaustion-runtime';
import { catalog } from './helpers/assistant-tool-catalog';
import { turn } from './assistant-turn-fixture';

jest.mock('@/lib/database/supabase-client', () => ({supabaseAdmin:{from:jest.fn(),rpc:jest.fn()}}));
jest.mock('@/lib/services/embeddings-service', () => ({EmbeddingsService:{generateEmbeddings:jest.fn()}}));
jest.mock('@/lib/services/workflow-robot/dispatch', () => ({fireWorkflowDispatch:jest.fn()}));
jest.mock('@vercel/sandbox', () => ({ Sandbox: {} }));
const site = randomUUID(), actor = randomUUID();
const category_id = randomUUID();
const rows = new Map<string, any>(), insert = jest.fn(), update = jest.fn();
let permitted = true, loseAckFor = '';
beforeEach(() => {
  jest.clearAllMocks(); rows.clear(); permitted = true; loseAckFor = '';
  jest.mocked(supabaseAdmin.rpc).mockImplementation(() => ({abortSignal:async () => ({data:permitted})}) as never);
  jest.mocked(supabaseAdmin.from).mockImplementation(table => {
    if (table === 'sites') {
      const q = { select:() => q, eq:() => q, abortSignal:() => q, maybeSingle:async () => ({data:{user_id:actor}}) };
      return q as never;
    }
    if (table !== 'records') throw new Error('Unexpected table');
    let fields:any, id = '';
    const q = { insert:(v:any) => { fields = v; insert(v); id = randomUUID(); return q; },
      update:(v:any) => { fields = v; update(v); return q; }, eq:(key:string,v:string) => {if (key === 'id') id = v; return q;},
      is:() => q, select:() => q, single:async () => {
        if (fields) rows.set(id,{...rows.get(id),...fields,id});
        if (fields?.title === loseAckFor) throw new Error('database acknowledgement lost');
        return {data:structuredClone(rows.get(id))};
      } };
    return q as never;
  });
  jest.mocked(EmbeddingsService.generateEmbeddings).mockResolvedValue({embeddings:[],model:'offline'});
});

// Actual executePlanStep -> processAssistantTurn -> instance catalog -> tools
// router -> guarded recordTool -> canonical core. Only the LLM, DB, embeddings,
// and other I/O are faked. A fresh step invocation reloads the stored transcript.
function fixture(orphan = false) {
  const h = harness(), t = turn(), action = randomUUID();
  h.context.executionOptions.site_id = site; h.context.executionOptions.user_id = actor;
  const scope = {siteId:site, userId:actor, instanceId:h.context.executionOptions.instance_id, userMessageLogId:action};
  const claim = {site_id:site, user_id:actor, instance_id:scope.instanceId, claim_id:randomUUID(), plan_id:randomUUID()};
  if (orphan) {
    h.context.instance.user_id = actor;
    Object.assign(h.persisted,{id:claim.plan_id,metadata:{orphan_plan_action_id:randomUUID()}});
    delete h.persisted.steps[0].result;
  } else h.context.recoveryScope = scope;
  const tools = catalog(undefined, { '@/app/api/agents/tools/record/assistantProtocol':{recordTool},
    '@/app/api/agents/tools/router/screen-access':screenAccess }, screenAccess);
  t.getTools.mockImplementation(tools.getInstanceAssistantTools);
  h.processAssistantTurn.mockImplementation(t.run);
  const run = () => h.planSteps.executePlanStep(h.context,h.persisted,{id:'step-1'},orphan ? undefined : action,'lock',orphan ? claim : undefined);
  let lastReply:any;
  function modelCall(name:string, args:any, omitReply = false) {
    t.executor.mockImplementationOnce(async (messages,_instance,options) => {
      const id = randomUUID(), tool = options.custom_tools.find((t:any) => t.name === name);
      const execute = () => tool.execute(args);
      lastReply = options.executionBoundary ? await options.executionBoundary.executeTool({id,name,args},execute) : await execute();
      return h.toolTurn({...h.context,systemPrompt:options.system_prompt},messages,omitReply ? [] : [{id,name,args,reply:lastReply}]);
    });
    return run();
  }
  const record = (args:any, omitReply = false) => modelCall('tools',{action:'call',name:'record',args:JSON.stringify(args)},omitReply);
  const report = (status:'paused'|'failed') => modelCall('plan_result',{status,summary:'Review the remaining inventory.'});
  const resumeManually = () => { orphan = false; h.context.recoveryScope = scope; };
  return {h,t,run,modelCall,record,report,resumeManually,reply:() => lastReply};
}

it('keeps the exact orphan create receipt on explicit manual takeover and deduplicates a bulk subset', async () => {
  const f = fixture(true), item = {category_id,title:'Confirmed orphan insert'};
  expect((await f.record({action:'create',...item})).executionStatus).toBe('checkpointed');
  const priorId = f.reply().result.data.id;
  f.resumeManually();
  expect((await f.record({action:'bulk_create',items:[item,{category_id,title:'New'}]})).executionStatus).toBe('checkpointed');
  expect(f.reply().result.results[0]).toMatchObject({record_id:priorId,orphan_effect_receipt:{reused:true}});
  expect(f.reply().result.results[1].record_id).not.toBe(priorId);
  expect(insert.mock.calls.map(([r]) => r.title)).toEqual([item.title,'New']);
});

it.each(['paused','failed'] as const)('keeps a confirmed insert through a manual %s and rechecks permission before reuse', async status => {
  const f = fixture();
  await f.modelCall('tools',{action:'describe',name:'record'});
  expect(f.reply().parameters).toBeDefined();
  expect((await f.record({action:'create',category_id,title:'Stock',text:'Item'})).executionStatus).toBe('checkpointed');
  const id = f.reply().result.data.id;
  expect((await f.report(status)).executionStatus).toBe('checkpointed');
  permitted = false;
  await f.record({action:'create',category_id,title:'Stock',content:'Item'});
  expect(f.reply().success).toBe(false);
  permitted = true;
  expect((await f.record({action:'create',category_id,title:'Stock',description:'Item'})).executionStatus).toBe('checkpointed');
  expect(f.reply().result).toMatchObject({data:{id},orphan_effect_receipt:{reused:true}});
  expect(insert).toHaveBeenCalledTimes(1); expect(EmbeddingsService.generateEmbeddings).toHaveBeenCalledTimes(1);
  expect(fireWorkflowDispatch).toHaveBeenCalledTimes(1);
});

it('preserves each bulk item identity across single/subset/reordered calls and real A/B/A transitions', async () => {
  const f = fixture(), one = {category_id,title:'One'}, two = {category_id,title:'Two'};
  await f.record({action:'bulk_create',items:[one,two]});
  const [a,b] = f.reply().result.results.map((r:any) => r.record_id);
  expect(a).not.toBe(b);
  await f.report('paused');
  await f.record({action:'bulk_create',items:[two,one]});
  expect(f.reply().result.results).toMatchObject([{record_id:b,orphan_effect_receipt:{reused:true}},{record_id:a,orphan_effect_receipt:{reused:true}}]);
  await f.record({action:'create',...two});
  expect(f.reply().result).toMatchObject({data:{id:b},orphan_effect_receipt:{reused:true}});
  const items = [a,b].map(record_id => ({record_id,status:'active'}));
  await f.record({action:'bulk_update',items});
  await f.record({action:'update',record_id:a,status:'draft'});
  await f.record({action:'bulk_update',items:items.slice().reverse()});
  expect(f.reply().result.results[0].orphan_effect_receipt.reused).toBe(true);
  expect(f.reply().result.results[1].orphan_effect_receipt.reused).toBeUndefined();
  await f.record({action:'update',record_id:a,status:'active'});
  expect(f.reply().result.orphan_effect_receipt.reused).toBe(true);
  expect(rows.get(a).status).toBe('active'); expect(insert).toHaveBeenCalledTimes(2);
  expect(update.mock.calls.map(([v]) => v.status)).toEqual(['active','active','draft','active']);
});

it.each(['lost batch item acknowledgement','lost transcript receipt','legacy partial batch','unpaired receipt','ambiguous duplicate insert IDs'])(
  'leaves the step fenced without dispatching again: %s', async fault => {
    const f = fixture(), item = {category_id,title:'Item'};
    if (fault === 'legacy partial batch' || fault === 'unpaired receipt') {
      const args = {action:'call',name:'record',args:JSON.stringify({action:'bulk_create',items:[item,{category_id,title:'Other'}]})};
      const result = f.h.toolTurn(f.h.context,[],[{id:randomUUID(),name:'tools',args,reply:{success:false,name:'record',
        result:{success:false,results:[{index:0,record_id:randomUUID(),success:true},{index:1,success:false}]}}}]);
      if (fault === 'unpaired receipt') result.messages.splice(1,1);
      Object.assign(f.h.persisted.steps[0],{status:'in_progress',result:{assistant_execution:{version:1,state:'exhausted',turns:1,
        resultContractVersion:2,messages:result.messages}}});
    }
    if (fault === 'ambiguous duplicate insert IDs') {
      await f.record({action:'bulk_create',items:[item,item]});
      expect(new Set(f.reply().result.results.map((r:any) => r.record_id)).size).toBe(2);
    }
    loseAckFor = fault === 'lost batch item acknowledgement' ? 'NoAck' : '';
    const outcome = fault === 'lost batch item acknowledgement' ? await f.record({action:'bulk_create',items:[item,{category_id,title:loseAckFor},{category_id,title:'Never'}]})
      : await f.record({action:'create',...item},fault === 'lost transcript receipt');
    expect(outcome.executionStatus).toBe('reconciliation_required');
    expect(f.h.persisted.steps[0].result.assistant_execution.state).toBe('running');
    expect(insert).toHaveBeenCalledTimes(fault === 'lost batch item acknowledgement' || fault === 'ambiguous duplicate insert IDs' ? 2
      : fault === 'lost transcript receipt' ? 1 : 0);
    expect([...rows.values()].some(v => v.title === 'Never')).toBe(false);
  });