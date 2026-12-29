import { randomUUID } from 'node:crypto';
import { createRecruitmentTools } from '../recruitment';
import { createSalesContractTools } from '@/lib/sales-contracts/tools';
import { createHrTools } from '../tools';
import { routeTools } from '@/app/api/agents/tools/router/assistantProtocol';
import { SkillsService } from '@/lib/services/skills-service';

jest.mock('@/app/api/agents/tools/router/screen-access', () => ({
  ...jest.requireActual('@/app/api/agents/tools/router/screen-access'), assertToolScreenAccess: jest.fn(),
  loadToolScreenAccess: async () => ({ isAdmin: true, isSiteOwner: true, blockedScreens: [] }),
}));
const env = process.env;
beforeEach(() => {
  process.env = { ...env, HR_ADMIN_ASSISTANT_ENABLED: 'true', RECRUITMENT_ASSISTANT_ENABLED: 'true',
    SALES_CONTRACTS_ASSISTANT_ENABLED: 'true', ASSISTANT_DRAFT_WRITES_ENABLED: 'true', HR_ONBOARD_ASSISTANT_ENABLED: 'true' };
});
afterEach(() => { process.env = env; });
const scope = { siteId: randomUUID(), userId: randomUUID(), instanceId: randomUUID(), actionId: randomUUID() };
const job = { action: 'create_draft', title: 'Support', description: 'Helping customers', department: 'Care',
  location: 'Remote', branch: 'North', slug: 'support', capacity: 1 };
const sales = { action: 'create_draft', quotation_id: randomUUID(), template: 'Reviewed terms' };
const confirm = { action: 'create_draft', apply: true };

it('discovers individual recruitment screens and routes aggregate and private handoffs without PII', async () => {
  const dispatch = jest.fn().mockResolvedValue({ count: null });
  const router = routeTools(createRecruitmentTools(dispatch), scope).find(t => t.name === 'tools')!;
  expect((await router.execute({ action: 'list', screen: 'recruitment' })).tools).toHaveLength(5);
  expect((await router.execute({ action: 'list', screen: 'hrOffers' })).tools.map((t: {name:string}) => t.name)).toEqual(['hr_offers']);
  for (const [action, pending] of [['review_hire', 'hire'], ['review_contract', 'contract']]) {
    const result = await router.execute({ action: 'call', name: 'hr_offers', args: JSON.stringify({ action }) });
    expect(result.result).toEqual({ applied: false, requires_private_review: true, path: `/hr/offers?pending=${pending}` });
  }
  const call = (args: unknown) => router.execute({ action: 'call', name: 'hr_offers', args: JSON.stringify(args) });
  expect(await call({ action: 'review_hire', opening: 'care-team' })).toMatchObject({ result: { path: '/hr/offers?pending=hire&opening=care-team' } });
  expect(dispatch).toHaveBeenLastCalledWith('hr_offers', { action: 'handoff_pending', opening: 'care-team' });
  for (const filter of [{ opening: 'bad&pending=hire' }, { branch: 'North' }, { days: 7 }, { email: 'private' }]) {
    expect(await call({ action: 'review_contract', ...filter })).toMatchObject({ success: false });
  }
  expect(dispatch).toHaveBeenCalledTimes(3);
  expect(SkillsService.getSkillBySlugOrName('makinari-rrhh')?.content).toContain('review_hire');
  expect(SkillsService.getSkillBySlugOrName('makinari-commerce')?.content).toContain('prepare_send');
});

it.each([['hr_jobs', job], ['sales_contract_draft', sales]] as const)('routes %s with strict disjoint preview/confirmation and no substituted scope', async (name, input) => {
  const dispatch = jest.fn();
  const tools = [...createRecruitmentTools(dispatch), ...createSalesContractTools(dispatch)];
  const router = routeTools(tools, scope).find(t => t.name === 'tools')!;
  const call = (args: unknown) => router.execute({ name, action: 'call', args: JSON.stringify(args) });
  for (const args of [{ ...input, apply: true }, { ...input, user_id: scope.userId }, { ...confirm, nonce: randomUUID() },
    { action: 'send' }, { action: 'publish' }, name === 'hr_jobs' ? { ...job, slug: 'apply' } : { ...sales, template: '' }]) {
    expect(await call(args)).toMatchObject({ success: false });
  }
  expect(dispatch).not.toHaveBeenCalled();
  const nonce = randomUUID(), id = randomUUID();
  dispatch.mockResolvedValueOnce({ nonce }).mockResolvedValueOnce(name === 'hr_jobs' ? { saved: true } : { id, revision: 1 });
  expect(await call(input)).toMatchObject({ success: true, result: { saved: false, confirmation_message: `Confirm draft ${name}: ${nonce}` } });
  expect(await call(confirm)).toMatchObject({ success: true, result: name === 'hr_jobs'
    ? { saved: true, published: false } : { saved: true, sent: false, path: `/contracts/${id}` } });
  expect(dispatch.mock.calls).toEqual([[name, input], [name, confirm]]);
  dispatch.mockResolvedValueOnce({ nonce, email: 'private' });
  expect(await call(input)).toMatchObject({ success: false, result: { automatic_retry: false } });
  process.env.ASSISTANT_DRAFT_WRITES_ENABLED = 'false';
  expect(await call(confirm)).toMatchObject({ success: false });
  expect(dispatch).toHaveBeenCalledTimes(3);
});

it('only onboards one confirmed direct employee and returns an aggregate', async () => {
  const dispatch = jest.fn();
  const beforeOnboard = jest.fn();
  expect(createHrTools(scope, dispatch).find(t => t.name === 'hr_contracts')!.parameters.properties.action.enum).not.toContain('onboard');
  const contracts = createHrTools(scope, dispatch, beforeOnboard).find(t => t.name === 'hr_contracts')!;
  const item = { name: 'New hire', email: 'new@example.invalid', branch: null, template: 'Standard',
    starts: '2027-01-01', ends: null, rate: 14, reason: 'Onboarding' };
  const action = 'onboard';
  for (const items of [[item, { ...item, name: 'Other' }], [{ ...item, employee_id: randomUUID() }], [{ ...item, ends: '2026-12-31' }]]) {
    expect(await contracts.execute({ action, items })).toMatchObject({ executed: false });
  }
  const confirmation_message = `Confirm HR contracts.onboard (1): ${randomUUID()}`;
  beforeOnboard.mockRejectedValueOnce(new Error('Detached'));
  expect(await contracts.execute({ action, apply: true })).toMatchObject({ executed: false });
  dispatch.mockResolvedValueOnce({ confirmation_message, count: 1 }).mockResolvedValueOnce({ results: [{ outcome: 'created' }] });
  expect(await contracts.execute({ action, items: [item] })).toMatchObject({ applied: false, confirmation_message });
  expect(await contracts.execute({ action, apply: true })).toEqual({ applied: true, success: true, count: 1,
    counts: { created: 1 }, operation: 'contracts.onboard', details_screen: '/hr/contracts' });
  expect(dispatch.mock.calls).toEqual([[scope, 'contracts.onboard', [item], false], [scope, 'contracts.onboard', null, true]]);
  process.env.HR_ONBOARD_ASSISTANT_ENABLED = 'false';
  expect(createHrTools(scope, dispatch, beforeOnboard).find(t => t.name === 'hr_contracts')!.parameters.properties.action.enum).not.toContain('onboard');
  expect(await contracts.execute({ action, apply: true })).toMatchObject({ executed: false });
  expect(dispatch).toHaveBeenCalledTimes(2);
});