import { randomBytes, randomUUID } from 'node:crypto';
import OpenAI from 'openai';
import { createOpenRouterClient } from '../openrouter';
import { askEffort } from '../customer-chat-client';
import { markPreview, markSample } from '../../robot-instance/preview-evidence';
import { getExecutionRouting, resolveExecutionRouting, withExecutionRouting,
  requiresPlatformInferenceCredits, assertPlatformInference, type ExecutionRoutingReference } from '../customer-routing';
import { chargeOpenRouterUsage } from '../../billing/openrouter-usage-billing';
import { createRequirementAssistantBilling } from '@/app/api/robots/instance/assistant/requirement-billing';
import { memorySummarizer } from '@/app/api/robots/instance/assistant/requirement-memory-inference';
import { memoryBudget } from '@/app/api/robots/instance/assistant/requirement-memory';
import { createRedactor } from '@/lib/harness/security';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { getCustomerSelection, resolveCustomerCredential } from '@/lib/integrations/openrouter/store';
import { AIAgentExecutor } from '@/lib/custom-automation/ai-agent-executor';
import { getProviderRetryDecision } from '../provider-retry-policy';
import { askInference } from '@/app/api/robots/instance/assistant/ask-inference';
import type { AssistantContext } from '@/app/api/robots/instance/assistant/types';

jest.mock('openai', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@/lib/security/tool-request-principal',()=>({canToolPrincipalAccessSite:async()=>true}));
jest.mock('@/lib/services/robot-instance/assistant-recovery',()=>({assertAssistantRecoveryActive:async()=>{}}));
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { rpc: jest.fn() } }));
jest.mock('@/lib/integrations/openrouter/store', () => ({
  getCustomerSelection: jest.fn(), resolveCustomerCredential: jest.fn(),
}));

const siteId = randomUUID();
const key = randomBytes(24).toString('hex');
const ref: ExecutionRoutingReference = { payer: 'customer', siteId,
  connectionId: randomUUID(), policyVersion: 3, credentialVersion: 2 };
const capability = { mode: 'manual', modelId: 'vendor/customer-model', status: 'unverified', reason: 'Offline' };
const credentials = { apiKey: key, capabilities: Object.fromEntries(
  ['text', 'tools', 'structured', 'vision', 'summary'].map(name => [name, { ...capability }])),
   catalog: [{ id: capability.modelId, contextLength: 128000, inputModalities:['text','image'], outputModalities:['text'], supportedParameters:['tools','structured_outputs'] }] };
const create = jest.fn();
const rpc = jest.mocked(supabaseAdmin.rpc);
const restore = (operation: () => Promise<any>) => withExecutionRouting(ref, siteId, operation);
const successfulRpc = async (name: string, args: any) => ({ error: null,
  data: name === 'openrouter_customer_dispatch' ? { claimed: true, event_id: args.p_intent.event_id } : null });

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(resolveCustomerCredential).mockResolvedValue(credentials as any);
  jest.mocked(getCustomerSelection).mockResolvedValue({ ...ref } as any);
  jest.mocked(OpenAI).mockImplementation(() => ({ chat: { completions: { create } } }) as any);
  rpc.mockImplementation(successfulRpc as any);
  create.mockResolvedValue({ id: 'generation-test', model: capability.modelId,
    usage: { cost: 0, is_byok: true, cost_details: { upstream_inference_cost: 0.0158375 } }, choices: [{ message: { content: 'Done' }, finish_reason: 'stop' }] });
});

it.each(['objective','review'] as const)('charges only the scoped BYOK receipt for Ask %s and refuses a different model',async phase=>{
  const scope={siteId,userId:randomUUID(),instanceId:randomUUID(),userMessageLogId:randomUUID(),turnId:randomUUID()};
  const context={executionRouting:ref,recoveryScope:scope,executionOptions:{site_id:siteId,ai_model:capability.modelId,reasoningEffort:'high'}} as AssistantContext;
  const output=phase==='objective' ? {kind:'answer',criteria:[],operations:[],qualitative:false} : {decision:'accept',gaps:[]};
  const catalog=[{...credentials.catalog[0],supportedParameters:['tools','structured_outputs','reasoning']}];
  const claim=jest.fn(async()=>{});
  jest.mocked(resolveCustomerCredential).mockResolvedValue({...credentials,catalog} as never);
  create.mockResolvedValueOnce({id:randomUUID(),model:capability.modelId,usage:{cost:0,is_byok:true,cost_details:{upstream_inference_cost:0.01}},
    choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(output)}}]});
  await expect(restore(()=>askInference(context,phase,{request:'What is a CRM?'},claim))).resolves.toEqual(output);
  expect(create.mock.calls[0][0]).toMatchObject({model:capability.modelId,reasoning:{effort:'high'}});
  expect(create.mock.calls[0][0]).not.toHaveProperty('tools');
  expect(rpc.mock.calls.map(([name])=>name)).toEqual(['openrouter_customer_dispatch','openrouter_customer_receipt']);
  expect(rpc.mock.calls[0][1]?.p_intent).toMatchObject({capability:'structured',operation_key:`ask-${phase}:${scope.userMessageLogId}:${scope.turnId}:0`});
  expect(JSON.stringify(rpc.mock.calls)).not.toContain(key);
  context.executionOptions.ai_model='vendor/other';
  await expect(restore(()=>askInference(context,phase,{request:'What is a CRM?'},claim))).rejects.toThrow();
  expect(claim).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledTimes(1);
});

it('resolves a credential-free pinned reference; absence alone keeps global selection', async () => {
  expect(await resolveExecutionRouting(siteId)).toEqual(ref);
  expect(JSON.stringify(await resolveExecutionRouting(siteId))).not.toContain(key);
  jest.mocked(getCustomerSelection).mockResolvedValue(null);
  expect(await resolveExecutionRouting(siteId)).toEqual({ payer: 'platform', siteId });
  jest.mocked(getCustomerSelection).mockRejectedValue(new Error('outage'));
  await expect(resolveExecutionRouting(siteId)).rejects.toThrow('outage');
});

it.each([true,false])('only forwards supported normalized effort to the pinned customer model: %s',async supported=>{
  const model='openai/gpt-6.3-astra';
  jest.mocked(resolveCustomerCredential).mockResolvedValue({...credentials,
    capabilities:{text:{...capability,modelId:model}},catalog:[{...credentials.catalog[0],id:model,
      supportedParameters:supported?['reasoning']:[]}] } as any);
  await restore(async()=>{
    await createOpenRouterClient().chat.completions.create({model,messages:[],[askEffort]:'high',reasoning:{effort:'low',arbitrary:'ignored'}} as any);
    expect(create.mock.calls[0][0].reasoning).toEqual(supported?{effort:'high'}:undefined);
    await createOpenRouterClient().chat.completions.create({model,messages:[],reasoning:{effort:'high'}} as any);
    expect(create.mock.calls[1][0].reasoning).toBeUndefined();
    const executor=new AIAgentExecutor({model,siteId});
    await executor.act({tools:[],prompt:'Hello',askReasoning:true,reasoningEffort:'medium',maxIterations:1});
    expect(create.mock.calls[2][0].reasoning).toEqual(supported?{effort:'medium'}:undefined);
    expect(create.mock.calls[2][0][askEffort]).toBeUndefined();
    await createOpenRouterClient().chat.completions.create({ model, messages: [], [askEffort]:'astra-max' } as never);
    expect(create.mock.calls[3][0].reasoning).toEqual(supported ? { effort: 'high' } : undefined);
  });
});

it('uses the authorized Brain pair only on tagged Ask requests and records the actual model', async () => {
  const catalog = [credentials.catalog[0], ...['openai/gpt-6.2-sol','openai/gpt-6.3-astra'].map(id => ({
    ...credentials.catalog[0], id, supportedParameters: ['tools','structured_outputs','reasoning'],
  }))];
  const policies = { ...credentials.capabilities, tools: { ...capability, brain: true } };
  jest.mocked(resolveCustomerCredential).mockResolvedValue({ ...credentials, catalog, capabilities: policies } as never);
  await restore(async () => {
    const client = createOpenRouterClient();
    const request = { model: 'ignored', messages: [], tools: [{ type: 'function' }] };
    await client.chat.completions.create({ ...request, [askEffort]: 'astra-max' } as never);
    expect(create.mock.calls[0][0]).toMatchObject({ model: catalog[2].id, reasoning: { effort: 'max' } });
    expect(rpc.mock.calls[0][1]?.p_intent).toMatchObject({ requested_model: catalog[2].id });
    await client.chat.completions.create({ ...request, [askEffort]: 'medium' } as never);
    expect(create.mock.calls[1][0]).toMatchObject({ model: catalog[1].id, reasoning: { effort: 'medium' } });
    await client.chat.completions.create(request as never);
    expect(create.mock.calls[2][0].model).toBe(capability.modelId);
    catalog.pop();
    await expect(client.chat.completions.create({ ...request, [askEffort]: 'astra-max' } as never)).rejects.toThrow();
    expect(create).toHaveBeenCalledTimes(3);
  });
});

it('routes customer with no platform key, records external receipt, never charges platform', async () => {
  await restore(async () => {
    expect(requiresPlatformInferenceCredits(siteId)).toBe(false);
    const client = createOpenRouterClient({ env: {} });
    const result = await client.chat.completions.create({ model: 'ignored/global', messages: [], stream: false });
    await chargeOpenRouterUsage({ siteId, eventId: randomUUID(), usage: result.usage, generationId: result.id });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ model: capability.modelId,
      provider: { allow_fallbacks: false, require_parameters: true } }), expect.objectContaining({ maxRetries: 0 }));
    expect(jest.mocked(OpenAI).mock.calls[0][0]?.apiKey).toBe(key);
    expect(rpc.mock.calls.map(call => call[0])).toEqual(['openrouter_customer_dispatch', 'openrouter_customer_receipt']);
    expect(JSON.stringify(rpc.mock.calls)).not.toContain(key);
  });
  expect(requiresPlatformInferenceCredits(siteId)).toBe(true);
});

it('summarizes under the pinned customer capability and requirement ledger, never as a work turn', async () => {
  const run = { siteId, sessionId: randomUUID(), runId: randomUUID(), requirementId: randomUUID(),
    userId: randomUUID(), instanceId: randomUUID(), executionGeneration: 3 };
  const active = jest.fn(async () => {});
  const boundary = { billing: createRequirementAssistantBilling(run, active), beforeModel: jest.fn(),
    onModelMessage: jest.fn(), executeTool: jest.fn(), afterTurn: jest.fn() };
  const memory = { goal: 'Audit', constraints: 'No writes', decisions: 'Compare annual prices', progress: '17 entries',
    evidence: '[12]', unresolved: 'Unverified tax', next: 'Read tax rates' };
  create.mockResolvedValueOnce({ id: randomUUID(), model: capability.modelId, usage: { cost: 0, is_byok: true,
    cost_details: { upstream_inference_cost: 0.015 } }, choices: [{ finish_reason: 'stop',
      message: { role: 'assistant', content: JSON.stringify(memory) } }] });
  await restore(async () => {
    expect(await memoryBudget(siteId)).toBeLessThan(128000);
    const summarize = memorySummarizer(run, undefined, boundary, active, createRedactor());
    const result = await summarize({ objective: 'Audit', observations: ['[12] 17 entries'], start: 0, end: 13, uncertain: 0 });
    expect(result).toEqual(memory);
  });
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0].tools).toBeUndefined();
  expect(rpc.mock.calls.map(([name]) => name)).toEqual(['openrouter_customer_dispatch', 'openrouter_customer_receipt']);
  expect(rpc.mock.calls[0][1]?.p_intent).toMatchObject({ capability: 'summary',
    operation_key: `requirement-summary:${run.sessionId}:3:0:13:0` });
  expect(boundary.onModelMessage).not.toHaveBeenCalled();
  expect(boundary.executeTool).not.toHaveBeenCalled();
  expect(JSON.stringify(rpc.mock.calls)).not.toContain(key);
});

it('fits a scoped plan to the pinned customer model and final byte fence without consuming an extra dispatch ordinal', async () => {
  const size = 4800;
  jest.mocked(resolveCustomerCredential).mockResolvedValue({ ...credentials,
    catalog: [{ ...credentials.catalog[0], contextLength: size, maxCompletionTokens: 256 }] } as never);
  await restore(async () => {
    const agent = new AIAgentExecutor({ siteId, model: 'unrelated/unused-model' });
    const history = [{ role: 'user' as const, content: 'objective' },
      ...Array.from({length: 30}, (_, i) => ({ role: 'assistant' as const, content: `previous ${i}: ${'x'.repeat(400)}` })),
      { role: 'user' as const, content: 'Current follow-up' }];
    const turn = await agent.act({ planContextView: true, maxIterations: 1, maxOutputTokens: 512,
      tools: [], system: 'Rules', messages: history });
    const payload = create.mock.calls[0][0];
    expect(payload.model).toBe(capability.modelId);
    expect(payload.max_tokens).toBe(256);
    expect(Buffer.byteLength(JSON.stringify(payload)) + payload.max_tokens).toBeLessThanOrEqual(size);
    expect(payload.messages.at(-1)).toEqual(history.at(-1));
    expect(payload.messages.length).toBeLessThan(history.length);
    expect(turn.messages.slice(1, -1)).toEqual(history);
    expect(create).toHaveBeenCalledTimes(1);
    expect(rpc.mock.calls.map(([name]) => name)).toEqual(['openrouter_customer_dispatch','openrouter_customer_receipt']);
    const stop = await agent.act({ planContextView: true, system: 'irreducible'.repeat(800),
      tools: [], prompt: 'Current task', maxOutputTokens: 512 });
    expect(stop.planContextOverflow).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledTimes(2);
  });
});

it.each(['preview','sample'])('pins Canvas %s to Assistant rather than a separate vision model, enforcing vision policy',async kind=>{
  const trace={id:randomUUID(),frames:1};
  const image={type:'image_url' as const,image_url:{url:'data:image/jpeg;base64,/9j/2Q=='}};
  const messages=[{role:'user' as const,content:[kind==='preview'?markPreview(image,trace):markSample(image)]}];
  const mixed={...credentials,capabilities:{...credentials.capabilities,vision:{...capability,modelId:'vendor/separate-vision'}},
    catalog:[...credentials.catalog,{...credentials.catalog[0],id:'vendor/separate-vision'}]};
  jest.mocked(resolveCustomerCredential).mockResolvedValue(mixed as never);
  await restore(async()=>{
    const client=createOpenRouterClient();
    await client.chat.completions.create({model:capability.modelId,messages});
    expect(create.mock.calls[0][0].model).toBe(capability.modelId);
    expect(JSON.stringify(create.mock.calls[0][0])).not.toContain(trace.id);
    jest.mocked(resolveCustomerCredential).mockResolvedValue({...mixed,capabilities:{...mixed.capabilities,vision:{...capability,mode:'disabled'}}} as never);
    await expect(client.chat.completions.create({model:capability.modelId,messages})).rejects.toMatchObject({code:'CUSTOMER_CAPABILITY_UNAVAILABLE'});
    expect(create).toHaveBeenCalledTimes(1);
  });
});

it('uses the primary model for combined capabilities even when independent pins differ',async()=>{
  const mixed={...credentials,capabilities:{...credentials.capabilities,structured:{...capability,modelId:'vendor/structured-only'}},
    catalog:[...credentials.catalog,{id:'vendor/structured-only',contextLength:128000,inputModalities:['text'],outputModalities:['text'],supportedParameters:['structured_outputs']}]};
  jest.mocked(resolveCustomerCredential).mockResolvedValue(mixed as never);
  await restore(async()=>{
    await createOpenRouterClient().chat.completions.create({model:'ignored',messages:[],tools:[{type:'function',function:{name:'test'}}],response_format:{type:'json_object'}});
  });
  expect(create).toHaveBeenCalledWith(expect.objectContaining({model:capability.modelId}),expect.any(Object));
});

it('denies a combined request when the primary model lacks its secondary contract',async()=>{
  jest.mocked(resolveCustomerCredential).mockResolvedValue({...credentials,catalog:[{...credentials.catalog[0],supportedParameters:['tools']}]} as never);
  await restore(async()=>{
    await expect(createOpenRouterClient().chat.completions.create({model:'ignored',messages:[],tools:[{type:'function',function:{name:'test'}}],response_format:{type:'json_object'}})).rejects.toMatchObject({code:'CUSTOMER_COMBINED_CAPABILITY_UNSUPPORTED'});
  });
  expect(create).not.toHaveBeenCalled();expect(rpc).not.toHaveBeenCalled();
});

it('rejects empty/revoked credentials at dispatch without global fallback', async () => {
  await restore(async () => {
    const client = createOpenRouterClient();
    jest.mocked(resolveCustomerCredential).mockResolvedValue({ ...credentials, apiKey: '' } as any);
    await expect(client.chat.completions.create({ model: 'ignored', messages: [] })).rejects.toThrow('platform fallback');
    expect(OpenAI).not.toHaveBeenCalled();
  });
});

it('denies cross-site restore and child payer changes, keeps parallel scopes isolated', async () => {
  await expect(withExecutionRouting(ref, randomUUID(), async () => null)).rejects.toThrow();
  expect(resolveCustomerCredential).not.toHaveBeenCalled();
  await restore(async () => {
    await expect(withExecutionRouting({ payer: 'platform', siteId }, siteId, async () => null)).rejects.toThrow();
    expect(() => requiresPlatformInferenceCredits(randomUUID())).toThrow();
  });
  await Promise.all([restore(async () => {
    await Promise.resolve(); expect(getExecutionRouting()?.payer).toBe('customer');
  }), withExecutionRouting({ payer: 'platform', siteId: 'another' }, 'another', async () => {
    await Promise.resolve(); expect(getExecutionRouting()?.payer).toBe('platform');
  })]);
});

it('blocks explicit credentials, unsupported methods and unreceipted billing exemption', async () => {
  await restore(async () => {
    expect(() => createOpenRouterClient({ apiKey: key })).toThrow();
    expect(() => createOpenRouterClient().embeddings).toThrow();
    expect(() => assertPlatformInference('image')).toThrow();
    await expect(chargeOpenRouterUsage({ siteId, eventId: randomUUID(), usage: { is_byok: true, cost: 0 } })).rejects.toThrow('reconciliation');
    expect(rpc).not.toHaveBeenCalled();
  });
});

it('does not replay or charge platform after receipt failure or uncertain provider timeout', async () => {
  await restore(async () => {
    rpc.mockImplementation((async (name: string, args: any) => name === 'openrouter_customer_receipt'
      ? { error: new Error('write failure') } : successfulRpc(name, args)) as any);
    await expect(createOpenRouterClient().chat.completions.create({ model: 'ignored', messages: [] })).rejects.toThrow('do not replay');
    expect(create).toHaveBeenCalledTimes(1);
  });
  create.mockRejectedValue(new Error('timeout'));
  rpc.mockImplementation(successfulRpc as any);
  await restore(async () => {
    await expect(createOpenRouterClient().chat.completions.create({ model: 'ignored', messages: [] })).rejects.toThrow('do not replay');
    expect(rpc.mock.calls.at(-1)?.[1]).toEqual({ p_receipt: expect.objectContaining({ state: 'uncertain' }) });
  });
  expect(rpc.mock.calls.every(call => ['openrouter_customer_dispatch', 'openrouter_customer_receipt'].includes(call[0]))).toBe(true);
});

it('keeps requirement ownership checks but makes no credit reservations', async () => {
  await restore(async () => {
    const active = jest.fn().mockResolvedValue(undefined);
    const billing = createRequirementAssistantBilling({ siteId } as any, active);
    await billing.beforeDispatch({ eventId: randomUUID(), inputBytes: 10, maxOutputTokens: 20 });
    expect(active).toHaveBeenCalledTimes(1);
    expect(rpc).not.toHaveBeenCalled();
    const result = await createOpenRouterClient().chat.completions.create({ model: 'ignored', messages: [], stream: false });
    await billing.settle({ eventId: randomUUID(), usage: result.usage, generationId: result.id });
    expect(rpc.mock.calls.map(call => call[0])).toEqual(['openrouter_customer_dispatch', 'openrouter_customer_receipt']);
  });
});

it('records stream receipt before settlement and partial streams as uncertain', async () => {
  create.mockImplementation(async () => (async function* () {
    yield { id: 'stream-test', usage: { cost: 0.02 }, choices: [] };
    yield { id: 'stream-test', choices: [] };
  })());
  await restore(async () => {
    const stream = await createOpenRouterClient().chat.completions.create({ model: 'ignored', messages: [], stream: true });
    for await (const _chunk of stream) break;
    expect(rpc.mock.calls.at(-1)?.[1]).toEqual({ p_receipt: expect.objectContaining({ state: 'uncertain' }) });
  });
});

it('runs the real main executor and nested helper with zero platform charges', async () => {
  await restore(async () => {
    const executor = new AIAgentExecutor({ siteId });
    const result = await executor.act({ prompt: 'Offline task', tools: [], maxIterations: 1 });
    expect(result.text).toBe('Done');
    const nested = new AIAgentExecutor({ siteId });
    await nested.act({ prompt: 'Offline summary', tools: [], maxIterations: 1 });
    expect(create).toHaveBeenCalledTimes(2);
    expect(rpc.mock.calls.map(call => call[0])).toEqual(['openrouter_customer_dispatch', 'openrouter_customer_receipt', 'openrouter_customer_dispatch', 'openrouter_customer_receipt']);
  });
});

it('preserves client and receipt identity across nested restoration of the same pinned reference', async () => {
  await restore(async () => {
    const client = createOpenRouterClient();
    await restore(async () => {
      const result = await client.chat.completions.create({ model: 'ignored', messages: [], stream: false });
      await chargeOpenRouterUsage({ siteId, eventId: randomUUID(), usage: result.usage, generationId: result.id });
    });
  });
  expect(rpc).toHaveBeenCalledTimes(2);
});

it('treats stream EOF without terminal event as uncertain, not successful completion', async () => {
  create.mockResolvedValue((async function* () { yield { id: 'incomplete', choices: [], usage: { cost: 0 } }; })());
  await restore(async () => {
    const stream = await createOpenRouterClient().chat.completions.create({ model: 'ignored', messages: [], stream: true });
    await expect((async () => { for await (const _chunk of stream) { /* Consume fully. */ } })()).rejects.toThrow('do not replay');
    expect(rpc.mock.calls.at(-1)?.[1]).toEqual({ p_receipt: expect.objectContaining({ state: 'uncertain' }) });
  });
});

it('fails closed when the selected model disappears or its real context budget is exceeded', async () => {
  await restore(async () => {
    jest.mocked(resolveCustomerCredential).mockResolvedValue({ ...credentials, catalog: [] } as any);
    await expect(createOpenRouterClient().chat.completions.create({ model: 'ignored', messages: [] })).rejects.toThrow();
    jest.mocked(resolveCustomerCredential).mockResolvedValue({ ...credentials,
      catalog: [{ id: capability.modelId, contextLength: 100 }] } as any);
    await expect(createOpenRouterClient().chat.completions.create({ model: 'ignored', messages: [], max_tokens: 101 })).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
  });
});

it('does not exempt an ordinary global call based on provider is_byok or zero cost', async () => {
  rpc.mockResolvedValue({ data: { success: true }, error: null } as any);
  await chargeOpenRouterUsage({ siteId, eventId: randomUUID(), usage: { cost: 0, is_byok: true, cost_details: { upstream_inference_cost: 0.0158375 } } });
  expect(rpc).toHaveBeenCalledWith('bill_openrouter_generation', expect.objectContaining({ p_provider_cost: 0.0158375 }));
  expect(rpc.mock.calls.map(call => call[0])).toEqual(['bill_openrouter_generation']);
});

it('blocks a pre-created global transport inside customer scope before fetch', async () => {
  createOpenRouterClient({ env: { OPENROUTER_API_KEY: randomBytes(24).toString('hex') } });
  const transport = jest.mocked(OpenAI).mock.calls[0][0]?.fetch;
  expect(transport).toBeDefined();
  await restore(async () => {
    expect(() => transport!('https://example.invalid', {} as any)).toThrow('platform fallback');
  });
});

it('reports customer funding rejection from the real executor without requesting platform top-up', async () => {
  create.mockRejectedValue({ status: 402, error: { message: 'provider-private-error' } });
  await restore(async () => {
    await expect(new AIAgentExecutor({ siteId }).act({ prompt: 'Offline', tools: [], maxIterations: 1 }))
      .rejects.toMatchObject({ code: 'CUSTOMER_FUNDING_REQUIRED' });
    expect(create).toHaveBeenCalledTimes(1);
    expect(rpc.mock.calls.map(call => call[0])).toEqual(['openrouter_customer_dispatch', 'openrouter_customer_dispatch_reject']);
  });
});

it.each([{ status: 429 }, { status: 402 }, { cause: { code: 'EAI_AGAIN' } }, { cause: { code: 'ECONNREFUSED' } }])('retains sanitized transient customer admission classification %j', async facts => {
  const credential = randomBytes(24).toString('hex');
  const now = Date.now();
  create.mockRejectedValue({ ...facts, headers: { 'retry-after': '3600', authorization: credential }, error: { message: credential,
    ...(facts.status === 402 && { metadata: { limit_source: 'openrouter_in_flight_budget' } }) } });
  await restore(async () => {
    let caught: unknown;
    try { await createOpenRouterClient().chat.completions.create({ model: 'ignored', messages: [] }); }
    catch (error) { caught = error; }
    expect(caught).toMatchObject({ code: 'CUSTOMER_PROVIDER_TRANSIENT_REJECTED', status: 422 });
    expect(getProviderRetryDecision(caught)!.retryAt).toBeGreaterThanOrEqual(now + 3600000);
    expect(JSON.stringify(caught)).not.toContain(credential);
    expect(caught).not.toHaveProperty('cause');
    expect(caught).not.toHaveProperty('headers');
    expect(create).toHaveBeenCalledTimes(1);
    expect(rpc.mock.calls.map(call => call[0])).toEqual(['openrouter_customer_dispatch', 'openrouter_customer_dispatch_reject']);
  });
});

it('never authorizes customer retry with accepted usage or permanent rejection', async () => {
  await restore(async () => {
    create.mockRejectedValue({ status: 429, generationId: 'synthetic-generation', usage: { cost: 0.01 } });
    await expect(createOpenRouterClient().chat.completions.create({ model: 'ignored', messages: [] })).rejects.toThrow('do not replay');
    create.mockRejectedValue({ status: 401 });
    let caught: unknown;
    try { await createOpenRouterClient().chat.completions.create({ model: 'ignored', messages: [] }); }
    catch (error) { caught = error; }
    expect(getProviderRetryDecision(caught)).toBeUndefined();
  });
});