import { randomBytes, randomUUID } from 'node:crypto';
import { delegatedStore } from '@/lib/canvas/assistant/store';
import { assertAssistantRecoveryActive, initializeAssistantRecovery } from '@/lib/services/robot-instance/assistant-recovery';
import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';
import * as contracts from '@/lib/sales-contracts/tools';
import * as hr from '@/lib/hr/tools';
import * as recruitment from '@/lib/hr/recruitment';
import { catalog } from './helpers/assistant-tool-catalog';
import type { RequestExecutor } from '../request-catalog';
import { executeLiveAsk, type LiveAsk } from '../request-bound-ask';
import { processAssistantTurn } from '../assistant-turn-core';

jest.mock('@/lib/canvas/assistant/store', () => ({ delegatedStore: jest.fn() }));
jest.mock('@/app/api/agents/tools/router/screen-access', () => ({
  ...jest.requireActual('@/app/api/agents/tools/router/screen-access'), assertToolScreenAccess: jest.fn(),
}));
jest.mock('@/lib/database/supabase-client', () => ({}));
jest.mock('@/lib/services/robot-instance/assistant-recovery', () => ({
  assertAssistantRecoveryActive: jest.fn(), initializeAssistantRecovery: jest.fn(),
  markAssistantRecoveryInFlight: async () => ({ turnId: crypto.randomUUID() }),
}));
jest.mock('@/lib/services/robot-instance/assistant-image-content', () => ({ buildAssistantUserContent: () => 'Inspect' }));
jest.mock('@/lib/tools/resource-binding', () => ({ bindResource: () => ({ inspect: async () => [] }) }));
jest.mock('../execution-routing', () => ({ withAssistantRouting: (_s: string, _r: unknown, run: () => unknown) => run() }));
jest.mock('../assistant-context', () => ({
  prepareAssistantContext: async (instance_id: string, initialMessage: string, site_id: string, user_id: string) => ({
    systemPrompt: '', initialMessage, executionOptions: { instance_id, user_id, site_id },
  }),
}));
jest.mock('../direct-agent-step', () => ({ bindDirectPromptAgentStep: async () => true }));
jest.mock('../user-message-log', () => ({ setUserMessageStatus: async () => true }));
jest.mock('../request-catalog', () => ({}));
jest.mock('../request-assistant', () => ({}));
jest.mock('../assistant-turn-core', () => ({ processAssistantTurn: jest.fn() }));

const siteId = randomUUID(), instanceId = randomUUID(), actorId = randomUUID(), actionId = randomUUID();
const scope: LiveAsk = {
  siteId, instanceId, actorId, actionId, message: 'Inspect', ownerProof: randomBytes(32).toString('hex'),
  routing: { siteId, payer: 'platform' }, selectedSkills: { skills: [], skill_mode: 'auto' },
};
const original = process.env;
const rpc = jest.fn();
const args = { action: 'list' };
const request = new Request('https://example.invalid');
beforeEach(() => {
  jest.resetAllMocks();
  (delegatedStore as jest.Mock).mockResolvedValue({ actor: actorId, rpc });
  rpc.mockResolvedValue({ rows: [], more: false });
});
afterEach(() => { process.env = original; });

async function liveRouter(input: LiveAsk, req = request) {
  const factory = catalog(undefined, {
    '@/lib/hr/tools': hr, '@/lib/hr/recruitment': recruitment, '@/lib/sales-contracts/tools': contracts,
    '@/app/api/agents/tools/router/tool-routing-policy': jest.requireActual('@/app/api/agents/tools/router/tool-routing-policy'),
  });
  let router: RoutedTool | undefined;
  (processAssistantTurn as jest.Mock).mockImplementation(async (_c, _m, _u, { access }: RequestExecutor) => {
    const { siteId, instanceId, actorId, actionId } = input;
    const source = { siteId, userId: actorId, instanceId, actionId };
    const tools = await factory.getInstanceAssistantTools(siteId, actorId, instanceId, [], undefined, undefined,
      undefined, undefined, undefined, undefined, source, undefined, 'assistant', undefined, undefined, undefined,
      true, true, undefined, true, { live: access });
    router = tools.find(t => t.name === 'tools');
    return { text: 'Inspected' };
  });
  await executeLiveAsk(req, input, new AbortController().signal);
  return router!;
}

it('offers all 13 tools and confirmed writes in every live workspace even with legacy switches set to false', async () => {
  process.env = { ...original, HR_ADMIN_ASSISTANT_ENABLED: 'false', RECRUITMENT_ASSISTANT_ENABLED: 'false',
    SALES_CONTRACTS_ASSISTANT_ENABLED: 'false', HR_ONBOARD_ASSISTANT_ENABLED: 'false', ASSISTANT_DRAFT_WRITES_ENABLED: 'false' };
  for (const workspace of [siteId, randomUUID()]) {
    const router = await liveRouter({ ...scope, siteId: workspace, routing: { siteId: workspace, payer: 'platform' } });
    for (const [name, action] of [
      ['hr_jobs', 'create_draft'], ['hr_applications', 'stage_counts'], ['hr_candidates', 'pool_counts'],
      ['hr_interviews', 'upcoming'], ['hr_offers', 'review_hire'], ['hr_employees', 'list'], ['hr_contracts', 'onboard'],
      ['hr_attendance', 'open_shifts'], ['hr_corrections', 'list'], ['sales_contracts', 'list'],
      ['sales_contract_review', 'prepare_send'], ['sales_contract_draft', 'create_draft'], ['sales_contract_billing', 'status'],
    ]) {
      const description = await router.execute({ action: 'describe', name });
      expect(description).toMatchObject({ success: true });
      expect(description.parameters.properties.action.enum).toContain(action);
    }
    rpc.mockResolvedValueOnce({ count: null });
    await router.execute({ action: 'call', name: 'hr_jobs', args: JSON.stringify(args) });
    expect(rpc).toHaveBeenLastCalledWith('recruitment_assistant', expect.objectContaining({ p_site: workspace, p_tool: 'hr_jobs' }));
    rpc.mockResolvedValueOnce({ saved: true });
    const result = await router.execute({ action: 'call', name: 'hr_jobs', args: JSON.stringify({ action: 'create_draft', apply: true }) });
    expect(result).toMatchObject({ success: true, result: { saved: true, published: false } });
    expect(rpc).toHaveBeenLastCalledWith('assistant_create_draft', expect.objectContaining({ p_site: workspace, p_tool: 'hr_jobs' }));
  }
});

it('delegates both HR RPCs only through the admitted actor and never returns the proof', async () => {
  const router = await liveRouter(scope);
  for (const [action, name] of [['list', 'hr_mcp_dispatch'], ['onboard', 'hr_mcp_onboard']]) {
    const apply = action === 'onboard';
    rpc.mockResolvedValueOnce({ results: [apply ? { outcome: 'created' } : { page_count: 2 }] });
    const result = await router.execute({ action: 'call', name: 'hr_contracts',
      args: JSON.stringify(apply ? { action, apply } : { action, items: [{}] }) });
    expect(rpc).toHaveBeenLastCalledWith(name, { p_site: siteId, p_action: actionId, p_instance: instanceId,
      p_proof: scope.ownerProof, p_apply: apply, p_items: apply ? null : [{}], p_operation: `contracts.${action}` });
    expect(result).toMatchObject({ success: true });
    expect(JSON.stringify(result)).not.toContain(scope.ownerProof);
  }
  (delegatedStore as jest.Mock).mockResolvedValueOnce({ actor: randomUUID(), rpc });
  await router.execute({ action: 'call', name: 'hr_contracts', args: JSON.stringify({ action: 'list', items: [{}] }) });
  expect(rpc).toHaveBeenCalledTimes(2);
});

async function run(input = scope, req = request, detached = () => false, draft = false) {
  let result: unknown;
  (processAssistantTurn as jest.Mock).mockImplementation(async (_context, _messages, _unused, { access }: RequestExecutor) => {
    if (access.salesContracts) {
      const [lookup, , create] = contracts.createSalesContractTools(access.salesContracts);
      result = draft ? await create.execute({ action: 'create_draft', apply: true }) : await lookup.execute(args);
    }
    return { text: 'Inspected' };
  });
  await executeLiveAsk(req, input, new AbortController().signal, { detached, protect() {} });
  return result;
}

it('binds template, quote and readiness lookups to the delegated read-only context RPC', async () => {
  const id = randomUUID();
  const operations = [ ['sales_contract_draft', { action: 'templates' }], ['sales_contracts', { action: 'for_quote', quotation_id: id }],
    ['sales_contract_review', { action: 'prepare_send', id, revision: 1 }] ] as const;
  (processAssistantTurn as jest.Mock).mockImplementation(async (_c, _m, _u, { access }: RequestExecutor) => {
    const tools = contracts.createSalesContractTools(access.salesContracts!);
    for (const [name, input] of operations) await tools.find(t => t.name === name)!.execute(input);
    return { text: 'Read' };
  });
  await executeLiveAsk(request, scope, new AbortController().signal, { detached: () => false, protect() {} });
  expect(rpc.mock.calls).toEqual(operations.map(([p_tool,p_input]) => ['assistant_contract_context', {
    p_site:siteId,p_instance:instanceId,p_action:actionId,p_proof:scope.ownerProof,p_tool,p_input,
  }]));
});

it('delegates draft confirmation only with the live proof and no model-supplied source rows', async () => {
  const id = randomUUID();
  rpc.mockResolvedValueOnce({ id, revision: 1 });
  expect(await run(scope, request, () => false, true)).toMatchObject({ saved: true, id, sent: false });
  expect(rpc.mock.calls).toEqual([['assistant_create_draft', { p_site: siteId, p_instance: instanceId,
    p_action: actionId, p_proof: scope.ownerProof, p_tool: 'sales_contract_draft', p_input: { action: 'create_draft', apply: true } }]]);
  expect(await run(scope, request, () => true, true)).toMatchObject({ success: false, automatic_retry: false });
  expect(rpc).toHaveBeenCalledTimes(1);
});

it('keeps bearer and owner proof off the conversation, binding the exact delegated RPC to the live action', async () => {
  expect(await run()).toEqual({ rows: [], more: false });
  expect(delegatedStore).toHaveBeenCalledWith(request);
  expect(rpc.mock.calls).toEqual([['sales_contract_assistant', {
    p_site: siteId, p_instance: instanceId, p_action: actionId, p_tool: 'sales_contracts', p_input: args, p_proof: scope.ownerProof,
  }]]);
  const serialized = JSON.stringify([jest.mocked(initializeAssistantRecovery).mock.calls, jest.mocked(processAssistantTurn).mock.calls]);
  expect(serialized).not.toContain(scope.ownerProof);
  expect(serialized).not.toContain('salesContracts');
});

it('withholds all three modules when pinned, in demo mode or without a valid action proof', async () => {
  const demo = new Request(request.url, { headers: { cookie: `market_fit_demo_site_id=${siteId}` } });
  const pinned = await liveRouter({ ...scope, context: { type: 'fixture', target: {} } });
  for (const router of [pinned, await liveRouter(scope, demo), await liveRouter({ ...scope, ownerProof: '' })]) {
    for (const name of ['hr_jobs', 'hr_employees', 'hr_contracts', 'sales_contracts']) {
      expect(await router.execute({ action: 'describe', name })).toMatchObject({ success: false });
    }
  }
  expect(delegatedStore).not.toHaveBeenCalled();
});

it('rejects changed actors and detached requests, and rechecks ownership after delegation', async () => {
  (delegatedStore as jest.Mock).mockResolvedValueOnce({ actor: randomUUID(), rpc });
  expect(await run()).toMatchObject({ success: false });
  expect(await run(scope, request, () => true)).toMatchObject({ success: false });
  (delegatedStore as jest.Mock).mockImplementationOnce(async () => {
    jest.mocked(assertAssistantRecoveryActive).mockRejectedValueOnce(Error('No longer active'));
    return { actor: actorId, rpc };
  });
  expect(await run()).toMatchObject({ success: false });
  expect(rpc).not.toHaveBeenCalled();
});