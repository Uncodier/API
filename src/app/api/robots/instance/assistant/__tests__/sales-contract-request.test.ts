import { randomBytes, randomUUID } from 'node:crypto';
import { delegatedStore } from '@/lib/canvas/assistant/store';
import { assertAssistantRecoveryActive, initializeAssistantRecovery } from '@/lib/services/robot-instance/assistant-recovery';
import { createSalesContractTools } from '@/lib/sales-contracts/tools';
import type { RequestExecutor } from '../request-catalog';
import { executeLiveAsk, type LiveAsk } from '../request-bound-ask';
import { processAssistantTurn } from '../assistant-turn-core';

jest.mock('@/lib/canvas/assistant/store', () => ({ delegatedStore: jest.fn() }));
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
const original = process.env.SALES_CONTRACTS_ASSISTANT_ENABLED;
const rpc = jest.fn();
const args = { action: 'list' };
const request = new Request('https://example.invalid');
beforeEach(() => {
  jest.resetAllMocks();
  process.env.SALES_CONTRACTS_ASSISTANT_ENABLED = 'true';
  (delegatedStore as jest.Mock).mockResolvedValue({ actor: actorId, rpc });
  rpc.mockResolvedValue({ rows: [], more: false });
});
afterEach(() => {
  if (original === undefined) delete process.env.SALES_CONTRACTS_ASSISTANT_ENABLED;
  else process.env.SALES_CONTRACTS_ASSISTANT_ENABLED = original;
});

async function run(input = scope, req = request, detached = () => false, draft = false) {
  let result: unknown;
  (processAssistantTurn as jest.Mock).mockImplementation(async (_context, _messages, _unused, { access }: RequestExecutor) => {
    if (access.salesContracts) {
      const [lookup, , create] = createSalesContractTools(access.salesContracts);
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
    const tools = createSalesContractTools(access.salesContracts!);
    for (const [name, input] of operations) await tools.find(t => t.name === name)!.execute(input);
    return { text: 'Read' };
  });
  await executeLiveAsk(request, scope, new AbortController().signal, { detached: () => false, protect() {} });
  expect(rpc.mock.calls).toEqual(operations.map(([p_tool,p_input]) => ['assistant_contract_context', {
    p_site:siteId,p_instance:instanceId,p_action:actionId,p_proof:scope.ownerProof,p_tool,p_input,
  }]));
});

it('delegates draft confirmation only with the live proof and no model-supplied source rows', async () => {
  const old = process.env.ASSISTANT_DRAFT_WRITES_ENABLED;
  try {
    process.env.ASSISTANT_DRAFT_WRITES_ENABLED = 'true';
    const id = randomUUID();
    rpc.mockResolvedValueOnce({ id, revision: 1 });
    expect(await run(scope, request, () => false, true)).toMatchObject({ saved: true, id, sent: false });
    expect(rpc.mock.calls).toEqual([['assistant_create_draft', { p_site: siteId, p_instance: instanceId,
      p_action: actionId, p_proof: scope.ownerProof, p_tool: 'sales_contract_draft', p_input: { action: 'create_draft', apply: true } }]]);
    expect(await run(scope, request, () => true, true)).toMatchObject({ success: false, automatic_retry: false });
    expect(rpc).toHaveBeenCalledTimes(1);
  } finally {
    if (old === undefined) delete process.env.ASSISTANT_DRAFT_WRITES_ENABLED;
    else process.env.ASSISTANT_DRAFT_WRITES_ENABLED = old;
  }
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

it('does not offer a read when pinned, disabled or in demo mode', async () => {
  expect(await run({ ...scope, context: { type: 'fixture', target: {} } })).toBeUndefined();
  const demo = new Request(request.url, { headers: { cookie: `market_fit_demo_site_id=${siteId}` } });
  expect(await run(scope, demo)).toBeUndefined();
  delete process.env.SALES_CONTRACTS_ASSISTANT_ENABLED;
  expect(await run()).toBeUndefined();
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