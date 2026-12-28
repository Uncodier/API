import { randomUUID } from 'node:crypto';
import * as screens from '@/app/api/agents/tools/router/screen-access';
import * as policy from '@/app/api/agents/tools/router/tool-routing-policy';
import * as contracts from '@/lib/sales-contracts/tools';
import { catalog } from './helpers/assistant-tool-catalog';

const original = process.env.SALES_CONTRACTS_ASSISTANT_ENABLED;
beforeEach(() => { process.env.SALES_CONTRACTS_ASSISTANT_ENABLED = 'true'; });
afterEach(() => {
  if (original === undefined) delete process.env.SALES_CONTRACTS_ASSISTANT_ENABLED;
  else process.env.SALES_CONTRACTS_ASSISTANT_ENABLED = original;
});

const names = ['sales_contracts', 'sales_contract_review', 'sales_contract_draft', 'sales_contract_billing'];
const siteId = randomUUID(), userId = randomUUID(), instanceId = randomUUID(), id = randomUUID();
const source = { siteId, userId, instanceId, actionId: randomUUID() };
const version = { id, revision: 2 };
const row = { ...version, status: 'review', renewal: '2028-02-29', has_quote: true, has_subscription: false };
const page = { rows: [row], more: false };
const summary = { revision: 2, characters: 205, recipients: 3, unresolved: true };
const billing = { linked: true, issued: 4, outstanding: 1, currency: 'USD' };

it('only discovers enabled, host-bound tools behind the current admin policy, never custom substitutes', async () => {
  let isAdmin = true;
  const factory = catalog(undefined, {
    '@/lib/sales-contracts/tools': contracts,
    '@/app/api/agents/tools/router/tool-routing-policy': policy,
  }, { ...screens, loadToolScreenAccess: async () => ({ isAdmin, blockedScreens: [] }) });
  const injected = names.map(name => ({ name, description: 'injected', parameters: {}, execute: jest.fn() }));
  const read = jest.fn(async () => page);
  const live = { ...source, inspect: async () => [], restricted: () => false, salesContracts: read };
  expect(factory.getAssistantToolDefinitions(siteId, userId, instanceId, injected).filter(t => names.includes(t.name))).toEqual([]);
  const router = async (access?: policy.ToolRequest, host: 'workflow' | 'assistant' = 'assistant', agent?: string) => {
    const tools = await factory.getInstanceAssistantTools(siteId, userId, instanceId, injected, agent, undefined, undefined,
      undefined, undefined, undefined, source, undefined, host, undefined, undefined, undefined, true, true, undefined,
      undefined, { live: access });
    return tools.find(t => t.name === 'tools')!;
  };
  const list = { action: 'list', screen: 'salesContracts' };
  const call = { action: 'call', name: names[0], args: JSON.stringify({ action: 'get', id }) };
  for (const candidate of [await router(), await router(live, 'workflow'), await router(live, 'assistant', 'gear'),
    await router({ ...live, actionId: randomUUID() }), await router({ ...live, userId: randomUUID() }),
    await router({ ...live, salesContracts: undefined })]) {
    expect(await candidate.execute(list)).toMatchObject({ tools: [] });
  }
  const enabled = await router(live);
  const offered = await enabled.execute(list);
  expect(offered.tools.map((t: { name: string }) => t.name)).toEqual(names);
  const actions = [['list', 'renewals_due', 'get', 'for_quote'], ['check', 'summarize', 'compare', 'prepare_send'], ['preview', 'propose_revision', 'templates'], ['status']];
  for (const [index, name] of names.entries()) {
    const description = await enabled.execute({ action: 'describe', name });
    expect(description).toMatchObject({ success: true, category: 'commerce', relevantScreens: ['salesContracts'], parameters: { type: 'object' } });
    expect(description.parameters.properties.action.enum).toEqual(actions[index]);
    expect(JSON.stringify(description)).not.toMatch(/injected|p_proof|p_site|actorId/);
  }
  expect(await enabled.execute({ ...list, screen: 'contracts' })).toMatchObject({ tools: [] });
  expect(await enabled.execute(call)).toMatchObject({ success: true, result: page });
  isAdmin = false;
  expect(await enabled.execute(list)).toMatchObject({ tools: [] });
  expect(await enabled.execute(call)).toMatchObject({ success: false });
  isAdmin = true;
  process.env.SALES_CONTRACTS_ASSISTANT_ENABLED = '1';
  expect(await (await router(live)).execute(list)).toMatchObject({ tools: [] });
  expect(await enabled.execute(call)).toMatchObject({ success: false });
  expect(read.mock.calls).toHaveLength(1);
  for (const tool of injected) expect(tool.execute).not.toHaveBeenCalled();
});

it('hands off only a current unsent revision and never sends or guesses signing state', async () => {
  const read = jest.fn();
  const [, review] = contracts.createSalesContractTools(read);
  const input = { action: 'prepare_send', ...version };
  const current = { ...version, status: 'review', empty_body: false, unresolved: false, roles: 2, recipients: 2, invalid_recipient: false };
  for (const item of [current, { ...current, signing: 'waiting' }, { ...current, signing: null, revision: 3 },
    { ...current, signing: null, id: randomUUID() }, { ...current, signing: null, roles: 13 }]) {
    read.mockResolvedValueOnce(item);
    expect(await review.execute(input)).toMatchObject({ success: false });
  }
  read.mockResolvedValueOnce({ ...current, signing: null, email: 'private' });
  expect(await review.execute(input)).toEqual({ sent: false, status: 'review', requires_private_review: true,
    blockers: [], roles: 2, recipients: 2, path: `/contracts/${id}?review=2` });
  expect(read).toHaveBeenLastCalledWith('sales_contract_review', input);
  read.mockResolvedValueOnce({ ...current, status: 'draft', signing: null, empty_body: true, recipients: 0 });
  expect(await review.execute(input)).toMatchObject({ sent: false, blockers: ['missing_text', 'missing_recipients', 'recipient_role_mismatch'] });
  read.mockResolvedValueOnce({ ...current, status: 'draft', signing: null, invalid_recipient: true, unresolved: true });
  expect(await review.execute(input)).toMatchObject({ sent: false, blockers: ['unresolved_variables', 'invalid_recipient'] });
});

it('lists only bounded template metadata and checks quote linkage without leaking source documents', async () => {
  const read = jest.fn();
  const [lookup, , draft] = contracts.createSalesContractTools(read);
  const template = { title: 'Support agreement', revision: 3, ambiguous: true };
  read.mockResolvedValueOnce({ rows: [{ ...template, body: 'private' }], more: false });
  expect(await draft.execute({ action: 'templates', search: ' Support ' })).toEqual({ rows: [template], more: false });
  expect(read).toHaveBeenLastCalledWith('sales_contract_draft', { action: 'templates', search: 'Support' });
  const query = { action: 'for_quote', quotation_id: randomUUID() };
  const linked = { ...row, signing: 'signed' };
  read.mockResolvedValueOnce({ rows: [{ ...linked, document: 'private' }], more: false });
  expect(await lookup.execute(query)).toEqual({ rows: [linked], more: false });
  for (const item of [row, { ...linked, has_quote: false }, { ...linked, has_subscription: true }]) {
    read.mockResolvedValueOnce({ rows: [item], more: false });
    expect(await lookup.execute(query)).toMatchObject({ success: false });
  }
  read.mockClear();
  for (const bad of [{ action: 'templates', search: ' ' }, { action: 'templates', status: 'draft' }, { action: 'templates', offset: -1 }]) {
    expect(await draft.execute(bad)).toMatchObject({ executed: false });
  }
  expect(await lookup.execute({ ...query, site_id: siteId })).toMatchObject({ executed: false });
  expect(read).not.toHaveBeenCalled();
});

it('projects only the safe receipt for each supported action, including nested rows', async () => {
  const privateValue = randomUUID();
  const read = jest.fn();
  const tools = contracts.createSalesContractTools(read);
  for (const [name, args, expected] of [
    [names[0], { action: 'list', status: 'review', offset: 10_000 }, page],
    [names[0], { action: 'renewals_due', from: '2028-01-01', to: '2028-03-31' }, page],
    [names[0], { action: 'get', id }, page],
    [names[1], { action: 'check', ...version }, summary],
    [names[1], { action: 'summarize', ...version }, summary],
    [names[1], { action: 'compare', ...version, previous: 1 }, { ...summary, changed: false }],
    [names[2], { action: 'preview', quotation_id: id }, { path: `/contracts/new?quote=${id}`, saved: false }],
    [names[2], { action: 'propose_revision', ...version }, { path: `/contracts/${id}`, saved: false }],
    [names[3], { action: 'status', ...version }, billing],
  ] as const) {
    read.mockResolvedValueOnce({ ...expected, document: privateValue, ...(expected === page && { rows: [{ ...row, email: privateValue }] }) });
    expect(await tools.find(tool => tool.name === name)!.execute(args)).toEqual(expected);
    expect(read).toHaveBeenLastCalledWith(name, args);
  }
});

it('rejects authority fields, wrong action shapes, out-of-range dates, paging and revisions before dispatch', async () => {
  const read = jest.fn();
  const [lookup, review, draft, status] = contracts.createSalesContractTools(read);
  for (const [tool, args] of [
    [lookup, { action: 'list', site_id: siteId }], [lookup, { action: 'get', id, user_id: userId }],
    [lookup, { action: 'list', status: 'signed' }], [lookup, { action: 'get', id, offset: 1 }],
    [lookup, { action: 'list', offset: 10_001 }], [lookup, { action: 'list', offset: -1 }],
    [lookup, { action: 'list', offset: '0' }], [lookup, { action: 'get', id: 'invalid' }],
    [lookup, { action: 'renewals_due', from: '2027-02-29', to: '2027-03-01' }],
    [lookup, { action: 'renewals_due', from: '2028-01-01', to: '2028-04-01' }],
    [lookup, { action: 'renewals_due', from: '2028-03-01', to: '2028-02-29' }],
    [review, { action: 'compare', ...version }], [review, { action: 'compare', ...version, previous: 0 }],
    [review, { action: 'check', ...version, previous: 1 }], [review, { action: 'summarize', id, revision: 0 }],
    [draft, { action: 'preview', quotation_id: id, url: 'https://example.invalid' }],
    [draft, { action: 'propose_revision', ...version, document: 'draft' }], [draft, { action: 'send', ...version }],
    [status, { action: 'status', id, revision: 1.5 }], [status, { action: 'charge', ...version }],
  ] as const) expect(await tool.execute(args)).toMatchObject({ success: false, executed: false });
  expect(read).not.toHaveBeenCalled();
});

it('withholds mismatched, oversized or malformed receipts and raw RPC failures', async () => {
  const read = jest.fn();
  const [lookup, review, draft, status] = contracts.createSalesContractTools(read);
  for (const [tool, args, response] of [
    [lookup, { action: 'get', id }, { rows: [{ ...row, id: randomUUID() }], more: false }],
    [lookup, { action: 'list' }, { rows: Array(21).fill(row), more: true }],
    [lookup, { action: 'list' }, { rows: [{ ...row, renewal: 'private' }], more: false }],
    [review, { action: 'check', ...version }, { ...summary, revision: 3 }],
    [draft, { action: 'preview', quotation_id: id }, { path: 'https://example.invalid', saved: false }],
    [draft, { action: 'propose_revision', ...version }, { path: `/contracts/${randomUUID()}`, saved: false }],
    [status, { action: 'status', ...version }, { ...billing, currency: 'private' }],
    [status, { action: 'status', ...version }, { ...billing, outstanding: 1.75 }],
  ] as const) {
    read.mockResolvedValueOnce(response);
    expect(await tool.execute(args)).toMatchObject({ success: false });
  }
  const detail = randomUUID();
  read.mockRejectedValueOnce(Error(detail));
  const response = await lookup.execute({ action: 'list' });
  expect(response).toMatchObject({ success: false });
  expect(JSON.stringify(response)).not.toContain(detail);
});