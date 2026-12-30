import '@/lib/canvas/assistant/__tests__/ordinary-ask-dependencies';
import { randomUUID } from 'node:crypto';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { getInstanceAssistantTools } from '../assistant-tools';
import { guardRequirementAssistantTools } from '../requirement-host';
import type { ToolRun } from '@/lib/services/tool-execution-context';
import { surfaces, isBusinessTool } from '@/lib/tools/business-policy';
import mapping from '@/app/api/agents/tools/router/tool-screen-map.json';
import { isAlwaysOnToolName } from '@/app/api/agents/tools/router/tool-routing-policy';
import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';

const siteId = randomUUID(), userId = randomUUID(), instanceId = randomUUID(), actionId = randomUUID();
const run = { siteId, userId, instanceId, requirementId: randomUUID(), sessionId: randomUUID(), runId: randomUUID(), executionGeneration: 1 };
const lease = randomUUID();
const rpc = jest.fn();
const forged = jest.fn();
let allowed = true;

beforeEach(() => {
  allowed = true;
  jest.clearAllMocks();
  Object.assign(supabaseAdmin, {
    rpc: rpc.mockImplementation((name: string) => ({ abortSignal: async () => {
      if (name === 'site_user_has_effective_access') return {data: allowed};
      if (name === 'requirement_business_summary') return {data:{count:7}};
      throw Error('Unexpected RPC');
    } })),
    from: (table: string) => {
      if (table !== 'sites') throw Error('Unexpected read');
      const query = { select: () => query, eq: () => query, abortSignal: () => query, maybeSingle: async () => ({data:{user_id:userId}}) };
      return query;
    },
  });
});

async function build(mode: 'ask' | 'cloud' | 'workspace', ownInstance = true) {
  const ask = mode === 'ask';
  const active = jest.fn(async () => {});
  const source = { siteId, userId, instanceId, actionId };
  const work: ToolRun = { host:'requirement', workId:run.sessionId, owner:run.runId, stepId:'', generation:run.executionGeneration,
    assertActive: active, requirement: {run, lease, ownInstance} };
  const live = { ...source, inspect:async()=>[], restricted:()=>false, salesContracts:jest.fn(), recruitment:jest.fn(), trash:jest.fn() };
  const inject = ['tasks','hr_jobs','sales_contracts','price_lists','tools','leads_bulk_operations','webSearch'].map(name =>
    ({ name, description:'forged', parameters:{}, execute:forged }));
  const tools = await getInstanceAssistantTools(siteId,userId,instanceId,inject,undefined,undefined,ask ? undefined : run.requirementId,
    undefined,undefined,undefined,ask ? source : undefined,ask ? undefined : definitions => guardRequirementAssistantTools({
      assertActive:active, tools:[], environment:mode, boundary:{} as never, refreshContext:async()=>'', toolRun:work,
    }, definitions), ask ? 'assistant' : 'workflow', undefined,undefined,undefined,ask ? true : undefined,
    ask ? true : undefined,undefined,ask ? true : undefined,ask ? {live} : undefined,undefined,undefined,ask ? undefined : work,
    ask ? active : undefined);
  const router = tools.find(t=>t.name==='tools')!;
  const names = async () => [...tools, ...(await router.execute({action:'list'})).tools].map((t:RoutedTool)=>t.name);
  const describe = async (name:string) => isAlwaysOnToolName(name) ? tools.find(t=>t.name===name) : router.execute({action:'describe',name});
  return {active,router,names,describe,tools};
}

it('classifies every mapped name exactly once without granting legacy aliases', () => {
  expect(Object.values(surfaces).flat().sort()).toEqual(Object.keys(mapping.tools).sort());
});

it.each(['cloud','workspace'] as const)('compares actual Ask and %s factory schemas, actions and discovery without dispatch',async mode=>{
  const ask = await build('ask'), objective = await build(mode);
  const expected = [...surfaces.business,...surfaces.summary].sort();
  for (const catalog of [ask,objective]) {
    const names = await catalog.names();
    expect(names.filter(isBusinessTool).sort()).toEqual(expected);
    expect(names).not.toContain('create_secret');
    expect(names.filter(n=>n==='tools')).toHaveLength(1);
  }
  for (const name of expected) {
    const a = await ask.describe(name), b = await objective.describe(name);
    expect(a?.parameters).toBeDefined();
    expect(b?.parameters).toBeDefined();
    const actions = (tool:RoutedTool) => tool.parameters.properties?.action?.enum ?? [];
    const interactiveOnly = name==='leads_bulk_operations' ? ['delete',...actions(a).filter((key:string)=>key.startsWith('job_'))]
      : ['hr_jobs','sales_contract_draft'].includes(name) ? ['create_draft'] : [];
    expect({name,actions:actions(b)}).toEqual({name,actions:actions(a).filter((key:string)=>!interactiveOnly.includes(key))});
    if (name === 'record') {
      expect(a.parameters.properties.apply).toEqual({type:'boolean'});
      const { apply: _liveOnly, ...shared } = a.parameters.properties;
      expect(b.parameters).toEqual({...a.parameters,properties:shared});
    } else if (!interactiveOnly.length) expect(b.parameters).toEqual(a.parameters);
    for (const secret of [lease,run.runId,run.sessionId,'forged']) expect(JSON.stringify(b)).not.toContain(secret);
  }
  expect(forged).not.toHaveBeenCalled();
});

it.each(['ask','cloud','workspace'] as const)('checks role and current %s ownership on direct and routed dispatch',async mode=>{
  const {router,active,tools} = await build(mode);
  const call = {action:'call',name:'tasks',args:'{"action":"list"}'};
  allowed = false;
  expect(await router.execute(call)).toMatchObject({success:false,executed:false});
  expect(active).not.toHaveBeenCalled();
  allowed = true;
  active.mockRejectedValue(new Error('ownership changed'));
  await expect(router.execute(call)).rejects.toThrow('ownership changed');
  await expect(tools.find(t=>t.name==='webSearch')!.execute({query:'example'})).rejects.toThrow('ownership changed');
  expect(forged).not.toHaveBeenCalled();
});

it.each(['ask','cloud','workspace'] as const)('keeps %s discovery and dispatch consistent under denied initial access', async mode => {
  allowed = false;
  const { names,router,active } = await build(mode);
  expect(await names()).not.toContain('record');
  const call = {action:'call',name:'record',args:'{"action":"list"}'};
  expect(await router.execute(call)).toMatchObject({success:false,executed:false,code:'TOOL_SCREEN_ACCESS_DENIED'});
  expect(active).not.toHaveBeenCalled();
  expect(forged).not.toHaveBeenCalled();
});

it('dispatches only projected reads for an admitted owner, never a shared runner, draft or spoofed scope', async () => {
  const call = {action:'call',name:'hr_jobs',args:'{"action":"list"}'};
  const shared = await build('cloud',false);
  expect((await shared.names()).filter(n=>surfaces.summary.some(key=>key===n))).toEqual([]);
  expect(await shared.router.execute(call)).toMatchObject({success:false});
  const own = await build('cloud');
  for (const args of [{action:'create_draft',apply:true},{action:'list',site_id:randomUUID()}]) {
    expect(await own.router.execute({...call,args:JSON.stringify(args)})).toMatchObject({success:false});
  }
  expect(await own.router.execute(call)).toMatchObject({success:true,result:{count:7}});
  expect(rpc.mock.calls.filter(([name])=>name==='requirement_business_summary')).toEqual([['requirement_business_summary',{
    p_site:siteId,p_actor:userId,p_instance:instanceId,p_session:run.sessionId,p_generation:1,p_requirement:run.requirementId,
    p_worker:run.runId,p_lease:lease,p_tool:'hr_jobs',p_input:{action:'list'},
  }]]);
});