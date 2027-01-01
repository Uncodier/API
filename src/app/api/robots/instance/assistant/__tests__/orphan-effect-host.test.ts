import { randomUUID } from 'node:crypto';
import { recordTool } from '@/app/api/agents/tools/record/assistantProtocol';
import { webSearchTool } from '@/app/api/agents/tools/webSearch/assistantProtocol';
import { guardToolScreen } from '@/app/api/agents/tools/router/screen-access';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { CreditService } from '@/lib/services/billing/CreditService';
import { getWebSearchConfig, searchWeb } from '@/lib/services/search/web-search';
import { EmbeddingsService } from '@/lib/services/embeddings-service';
import { orphanStepHost, orphanToolPolicy, startOrphanTurn } from '../orphan-step-host';
import { harness, clone } from './helpers/plan-exhaustion-runtime';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn(), rpc: jest.fn() } }));
jest.mock('@/lib/services/embeddings-service', () => ({ EmbeddingsService: { generateEmbeddings: jest.fn() } }));
jest.mock('@/lib/services/workflow-robot/dispatch', () => ({ fireWorkflowDispatch: jest.fn() }));
jest.mock('scrapybara/tools', () => ({ tool: jest.fn() }));
jest.mock('@/lib/services/search/web-search', () => ({ getWebSearchConfig: jest.fn(), searchWeb: jest.fn() }));
jest.mock('@/lib/services/billing/CreditService', () => ({ CreditService: { PRICING: { WEB_SEARCH: 0.1 },
  validateCredits: jest.fn(), deductCredits: jest.fn() } }));

const site = randomUUID(), actor = randomUUID(), row = randomUUID();
const ok = async () => {};
const credit = jest.mocked(CreditService), search = jest.mocked(searchWeb);
let permitted = true;
const insert = jest.fn(), update = jest.fn();
function fixture(gate = jest.fn(ok), history: any[] = [], retry = false) {
  const host = orphanToolPolicy(ok, gate, history, retry);
  const [record, web] = host.decorate([
    guardToolScreen(recordTool(site, actor, input => host.decorate.beforeEffect('record', input)), {siteId:site,userId:actor}),
    webSearchTool(site, input => host.decorate.beforeEffect('webSearch', input)),
  ]);
  async function call(name: 'record' | 'webSearch', args: any, routed = name === 'record') {
    const id = randomUUID();
    const reply = await host.boundary.executeTool({id, name:routed ? 'tools' : name, args}, async () => {
      const result = await (name === 'record' ? record : web).execute(args);
      return routed ? {name, success: result.success, result} : result;
    });
    return { reply, request:{role:'assistant',tool_calls:[{id,type:'function',function:{name:routed ? 'tools' : name,
      arguments:JSON.stringify(routed ? {action:'call',name,args:JSON.stringify(args)} : args)}}]},
      msg:{ role:'tool', name:routed ? 'tools' : name, tool_call_id:id, content:JSON.stringify(reply) } };
  }
  return { host, gate, call };
}
beforeEach(() => {
  jest.resetAllMocks(); permitted = true;
  jest.mocked(supabaseAdmin.rpc).mockImplementation(() => ({abortSignal:async () => ({data:permitted})}) as never);
  jest.mocked(supabaseAdmin.from).mockImplementation(table => {
    if (table === 'sites') {
      const siteRead = { select:() => siteRead, eq:() => siteRead, abortSignal:() => siteRead, maybeSingle:async () => ({data:{user_id:actor}}) };
      return siteRead as never;
    }
    if (table !== 'records') throw new Error('Unexpected table');
    const q = {insert, update, eq:() => q, is:() => q, select:() => q, single:async () => ({data:{id:row}})};
    insert.mockReturnValue(q); update.mockReturnValue(q); return q as never;
  });
  jest.mocked(EmbeddingsService.generateEmbeddings).mockResolvedValue({embeddings:[],model:'offline'});
  credit.validateCredits.mockResolvedValue(true); credit.deductCredits.mockResolvedValue({success:true});
  search.mockResolvedValue({success:true, data:{answer:'Observed answer', results:[]}} as any);
});

it.each([{action:'create',title:'No category'}, {action:'create',category_id:row,title:''}, {action:'update',record_id:row}, {action:'update',record_id:'not-uuid',title:'Try'},
  {action:'create',title:'Try',category_id:'not-uuid'}, {action:'create',category_id:row,title:'Try',items:[]}, {action:'update',record_id:row,node_id:row},
  {action:'create',category_id:row,title:'Try',content:'One',text:'Other'}])('rejects invalid record args as correctable before any effect', async args => {
  const f = fixture();
  expect((await f.call('record', args)).reply.result).toMatchObject({code:'INVALID_TOOL_ARGUMENTS', executed:false, effectStarted:false, recovery:{action:'fix_arguments'}});
  expect(f.gate).not.toHaveBeenCalled(); expect(EmbeddingsService.generateEmbeddings).not.toHaveBeenCalled(); expect(insert).not.toHaveBeenCalled();
  const {msg} = await f.call('record', {action:'create',category_id:randomUUID(),title:'Fixed'});
  expect(f.gate).toHaveBeenCalledTimes(1); expect(insert).toHaveBeenCalledTimes(1); f.host.assertHistory([msg], []);
});

it('reuses only a confirmed exact record outcome on contextual retry, with fresh admission', async () => {
  const f = fixture();
  const name = 'record';
  const args = {action:'update',record_id:row,status:'active'};
  const {request,msg} = await f.call(name, args); f.host.assertHistory([request,msg], []);
  const retry = fixture(jest.fn(ok), [request,msg], true);
  permitted = false; await expect(retry.call(name, args)).rejects.toThrow(); permitted = true;
  await expect(retry.call(name, {...args,user_id:randomUUID()})).rejects.toThrow();
  const reused = await retry.call(name, args);
  expect((reused.reply.result?.orphan_effect_receipt ?? reused.reply.orphan_effect_receipt).reused).toBe(true);
  retry.host.assertHistory([msg,reused.msg], [msg]); expect(retry.gate).not.toHaveBeenCalled();
  expect(update).toHaveBeenCalledTimes(1);
  await retry.call(name, {...args,status:'draft'});
  expect(update).toHaveBeenCalledTimes(2);
});

it.each([false,true])('a new search ID can refresh the same query (recovery: %s)', async retry => {
  const first = await fixture().call('webSearch', { query: 'Example' });
  const next = fixture(jest.fn(ok), [first.request, first.msg],retry);
  const {reply} = await next.call('webSearch', {query: ' Example '});
  expect(reply.orphan_effect_receipt.reused).toBeUndefined();
  expect(credit.deductCredits).toHaveBeenCalledTimes(2);
  expect(search).toHaveBeenCalledTimes(2);
});

it('executes the last A transition after B on the same orphan row; a later A/A is a historical observation', async () => {
  const history: any[] = [];
  for (const [i,status] of ['active','draft','active','active'].entries()) {
    const f = fixture(jest.fn(ok),history,i > 0);
    const {reply,request,msg} = await f.call('record',{action:'update',record_id:row,status});
    expect(!!reply.result.orphan_effect_receipt.reused).toBe(i === 3);
    f.host.assertHistory([...history,request,msg],history);
    history.push(request,msg);
  }
  expect(update.mock.calls.map(([fields]) => fields.status)).toEqual(['active','draft','active']);
});

it('does not invent a matching operation for a legacy receipt or cross the gate for the ambiguous write', async () => {
  const args = {action:'create',category_id:randomUUID(),title:'inventory'};
  const first = await fixture().call('record',args);
  delete first.reply.result.orphan_effect_receipt;
  const f = fixture(jest.fn(ok),[first.request,{...first.msg,content:JSON.stringify(first.reply)}],true);
  const {reply} = await f.call('record',args);
  expect(reply.result).toMatchObject({success:false,executed:false,effectStarted:false,code:'RECORD_RECONCILIATION_REQUIRED'});
  expect(f.gate).not.toHaveBeenCalled(); expect(insert).toHaveBeenCalledTimes(1);
});

it('returns an exact ledger replay as a tool observation without dispatch or a session stop',async()=>{
  const f=fixture();
  credit.deductCredits.mockResolvedValueOnce({success:false,alreadyDebited:true});
  const {reply}=await f.call('webSearch',{query:'Topic'});
  expect(reply).toMatchObject({code:'TOOL_CALL_ALREADY_EXECUTED',executed:false,previous_outcome:'unknown'});
  expect(search).not.toHaveBeenCalled();
  expect((await f.call('webSearch',{query:'Topic'})).reply.success).toBe(true);
  expect(search).toHaveBeenCalledTimes(1);
});

it.each(['debit-response-lost','search-response-lost','gate-ack-lost'])('leaves paid search fenced after %s', async loss => {
  const claim = {site_id:site,user_id:actor,instance_id:randomUUID(),plan_id:randomUUID(),claim_id:randomUUID()};
  let cp: any;
  const t = await startOrphanTurn(claim, {id:row,status:'pending'}, [{role:'user',content:'Search'}], new Date().toISOString(), async patch => {
    cp = patch.steps[0].result.assistant_execution;
    if (cp.state === 'running' && loss === 'gate-ack-lost') throw new Error('Acknowledgement lost');
  });
  const f = fixture(jest.fn(t.beforeWrite));
  credit.deductCredits.mockImplementation(async () => {
    expect(cp.state).toBe('running'); if (loss === 'debit-response-lost') throw new Error('No receipt'); return {success:true};
  });
  if (loss === 'search-response-lost') search.mockRejectedValueOnce(new Error('Search timed out'));
  await expect(f.call('webSearch', {query:'Topic'})).rejects.toThrow();
  await expect(f.call('webSearch', {query:'Topic'})).rejects.toThrow('reconciliation');
  expect(cp.state).toBe('running'); expect(t.gateAttempted()).toBe(true);
  await expect(startOrphanTurn(claim,{id:row,status:'in_progress',result:{assistant_execution:cp}},cp.messages,
    new Date().toISOString(), async () => { throw new Error('Unexpected reset'); })).rejects.toThrow('Invalid orphan continuation');
  expect(credit.deductCredits).toHaveBeenCalledTimes(loss === 'gate-ack-lost' ? 0 : 1);
});

it.each(['settled','debit-response-lost'])('recovers the gate acknowledgement in the original paid search only: %s', async outcome => {
  const h = harness();
  const claim = {site_id:site,user_id:actor,instance_id:randomUUID(),plan_id:randomUUID(),claim_id:randomUUID()};
  Object.assign(h.context.executionOptions, {site_id:site, user_id:actor, instance_id:claim.instance_id});
  h.context.instance.user_id = actor;
  Object.assign(h.persisted, {id:claim.plan_id, metadata:{orphan_plan_action_id:randomUUID()}});
  delete h.persisted.steps[0].result;
  let revision = 0;
  h.updateInstancePlanCore.mockImplementation(async (patch, options) => {
    expect(options.expectedUpdatedAt).toBe(h.persisted.updated_at);
    Object.assign(h.persisted.steps[0], clone(patch.steps[0]));
    h.persisted.updated_at = `revision-${++revision}`;
    if (h.persisted.steps[0].result?.assistant_execution?.state === 'running') throw new Error('Gate reply lost');
    return {success:true, data:{updated_at:h.persisted.updated_at}};
  });
  if (outcome === 'debit-response-lost') credit.deductCredits.mockRejectedValueOnce(new Error('Debit unconfirmed'));
  h.processAssistantTurn.mockImplementationOnce(async (ctx, messages) => {
    const host = orphanStepHost(ctx)!, id = randomUUID(), args = {query:'Topic'};
    const [web] = host.decorate([webSearchTool(site, input => host.decorate.beforeEffect('webSearch', input))]);
    const result = await host.boundary.executeTool({id, name:'webSearch', args}, () => web.execute(args));
    return h.result([...messages,{role:'tool',name:'webSearch',tool_call_id:id,content:JSON.stringify(result)}]);
  });
  const run = () => h.planSteps.executePlanStep(h.context, {id:claim.plan_id}, {id:'step-1'}, undefined, 'lock', claim);
  if (outcome === 'settled') expect((await run()).executionStatus).toBe('checkpointed');
  else {
    await expect(run()).rejects.toThrow('Debit unconfirmed');
    await expect(run()).rejects.toThrow('uncertain effects');
  }
  expect(h.single).toHaveBeenCalledTimes(1);
  expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
  expect(credit.deductCredits).toHaveBeenCalledTimes(1);
  expect(search).toHaveBeenCalledTimes(outcome === 'settled' ? 1 : 0);
});

it('does not gate pre-charge admission; a successful debit needs the exact native result in new history', async () => {
  const f = fixture();
  expect((await f.call('webSearch', {query:'  '})).reply).toMatchObject({executed:false,code:'INVALID_TOOL_ARGUMENTS'});
  jest.mocked(getWebSearchConfig).mockImplementationOnce(() => { throw new Error('Config unavailable'); });
  await expect(f.call('webSearch',{query:'Topic'})).rejects.toThrow('Config');
  credit.validateCredits.mockResolvedValueOnce(false);
  await expect(f.call('webSearch',{query:'Topic'})).rejects.toThrow('Insufficient credits');
  expect(f.gate).not.toHaveBeenCalled(); expect(credit.deductCredits).not.toHaveBeenCalled();
  const {reply,msg} = await f.call('webSearch',{query:'Topic'});
  expect(reply.success).toBe(true); f.host.assertHistory([msg],[]);
  for (const history of [[], [msg,msg], [{...msg,content:JSON.stringify({...reply,answer:'Different'})}], [{...msg,name:'record'}]]) {
    expect(() => f.host.assertHistory(history, [])).toThrow();
  }
  expect(() => f.host.assertHistory([msg], [msg])).toThrow();
});


it('refuses to release a later checkpoint if a prior native or legacy receipt disappears or changes', async () => {
  const {msg} = await fixture().call('webSearch',{query:'Topic'});
  const old = {role:'tool', name:'tools', tool_call_id:randomUUID(), content:JSON.stringify({name:'record',success:true,result:{success:true,data:{id:row}}})};
  const saved = [old,msg], note = {role:'assistant',content:'Finished'};
  const next = fixture(jest.fn(ok),saved,true);
  next.host.assertHistory([...saved,note], saved);
  for (const history of [[msg,note],[old,note],[{...old,content:'Changed'},msg,note]]) {
    expect(() => next.host.assertHistory(history,saved)).toThrow('Lost orphan tool history');
  }
});
