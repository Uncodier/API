import { randomUUID } from 'node:crypto';
import { createHrTools } from '../tools';
import { HrError } from '../transport';
import { assertToolScreenAccess, canUseToolScreen } from '@/app/api/agents/tools/router/screen-access';
import { SkillsService } from '@/lib/services/skills-service';
import { routeTools } from '@/app/api/agents/tools/router/assistantProtocol';

jest.mock('@/app/api/agents/tools/router/screen-access', () => ({
  ...jest.requireActual('@/app/api/agents/tools/router/screen-access'), assertToolScreenAccess: jest.fn(),
  loadToolScreenAccess: async () => ({ isAdmin: true, blockedScreens: [] }),
}));

const host = { userId: randomUUID(), siteId: randomUUID(), actionId: randomUUID(), instanceId: randomUUID() };
const dispatch = jest.fn();
const tools = createHrTools(host, dispatch);
const employees = tools.find(t => t.name === 'hr_employees')!;
const item = { name: 'Test Employee', email: null, branch: null };
beforeEach(() => jest.resetAllMocks());

it('bundles the discoverable skill, requires an admin and never accepts an incomplete host', () => {
  expect(SkillsService.searchSkills('RRHH contratos empleados asistencias correcciones')[0]?.slug).toBe('makinari-rrhh');
  expect(createHrTools({ ...host, actionId: '' }, dispatch)).toEqual([]);
  expect(tools).toHaveLength(4);
  for (const { name } of tools) {
    expect(SkillsService.getSkillBySlugOrName('makinari-rrhh')?.content).toContain(name);
    expect(canUseToolScreen(name, null)).toBe(false);
    expect(canUseToolScreen(name, { isAdmin: false, blockedScreens: [] })).toBe(false);
  }
});

it.each([
  { action: '__proto__', items: [{}] },
  { action: 'list', items: [] },
  { action: 'list', items: [{}], apply: true },
  { action: 'list', apply: true },
  { action: 'roster_import' },
  { action: 'roster_import', apply: true, items: [item] },
  { action: 'roster_import', apply: true, items: null },
  { action: 'roster_import', apply: true, confirmation_message: 'yes' },
  { action: 'list', items: [{}, {}] },
  { action: 'list', items: [{}], siteId: host.siteId },
  { action: 'roster_import', items: [item, { ...item, user_id: host.userId }] },
  { action: 'roster_import', items: [item, item] },
  { action: 'roster_import', items: Array(26).fill(item) },
])('rejects invalid or ambiguous batches before dispatch', async args => {
  expect(await employees.execute(args)).toMatchObject({ success: false, executed: false });
  expect(dispatch).not.toHaveBeenCalled();
});

it('rechecks access and dispatches one normalized batch in preview mode by default', async () => {
  const items = [item, { ...item, name: 'Second Employee' }];
  const message = `Confirm HR employees.roster_import (2): ${randomUUID()}`;
  dispatch.mockResolvedValue({ count: 2, confirmation_message: message });
  expect(await employees.execute({ action: 'roster_import', items })).toEqual({ success: true, operation: 'employees.roster_import', applied: false, confirmation_message: message, count: 2 });
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch).toHaveBeenCalledWith(host, 'employees.roster_import', items, false);
  (assertToolScreenAccess as jest.Mock).mockRejectedValueOnce(new Error('denied'));
  await expect(employees.execute({ action: 'roster_import', apply: true })).rejects.toThrow('denied');
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it('does not echo an unverified database result, extra fields or a malformed confirmation', async () => {
  for (const response of [{ results: [{ rows: [], private_field: 'not for chat' }] }, { results: [] }]) {
    dispatch.mockResolvedValueOnce(response);
    expect(await employees.execute({ action: 'list', items: [{}] })).toMatchObject({ success: false, automatic_retry: false });
  }
  dispatch.mockResolvedValueOnce({ count: 1, confirmation_message: 'unexpected data' });
  const result = await employees.execute({ action: 'roster_import', items: [item] });
  expect(result.success).toBe(false);
  expect(JSON.stringify(result)).not.toContain('unexpected data');
  dispatch.mockResolvedValueOnce({ results: [{ outcome: 'created' }] });
  expect(await employees.execute({ action: 'roster_import', apply: true })).toEqual({ success: true, applied: true, operation: 'employees.roster_import', count: 1, counts: { created: 1 }, details_screen: '/hr' });
});

it('handles database rejection and lost responses without retrying or printing provider details', async () => {
  dispatch.mockRejectedValueOnce(new HrError('forbidden', 403, 'HR access or confirmation denied.'));
  expect(await employees.execute({ action: 'list', items: [{}] })).toMatchObject({ success: false, code: 'forbidden', automatic_retry: false });
  dispatch.mockRejectedValueOnce(new Error('confidential DB context'));
  const result = await employees.execute({ action: 'roster_import', apply: true });
  expect(result).toMatchObject({ success: false, automatic_retry: false });
  expect(JSON.stringify(result)).not.toContain('confidential');
  expect(dispatch).toHaveBeenCalledTimes(2);
});

it('routes a bounded multi-employee attendance read using the published schema', async () => {
  const router = routeTools(tools, host).find(tool => tool.name === 'tools')!;
  const items = Array.from({ length: 5 }, () => ({ employee_id: randomUUID() }));
  const query = (rows: typeof items) => router.execute({ action: 'call', name: 'hr_attendance', args: JSON.stringify({ action: 'employee_punches', items: rows }) });
  const punch = { id: randomUUID(), action: 'in', recordedAt: '2026-11-30T10:37:21Z', timeZone: 'Europe/Madrid' };
  dispatch.mockResolvedValue({ results: items.map((_, i) => ({ rows: i ? [] : [punch], has_more: false })) });
  const reply = await query(items);
  expect(reply).toMatchObject({ success: true, result: { applied: false, count: 1, details_screen: '/attendance' } });
  for (const value of [punch.id, punch.recordedAt, punch.timeZone, ...items.map(i => i.employee_id)]) expect(JSON.stringify(reply)).not.toContain(value);
  expect(await query([...items, { employee_id: randomUUID() }])).toMatchObject({ success: false });
  expect(await query([items[0], items[0]])).toMatchObject({ success: false });
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it('routes preview and confirmation from separate actions without passing the rows to the second turn', async () => {
  const confirmHost = { ...host, actionId: randomUUID() };
  const preview = routeTools(tools, host).find(tool => tool.name === 'tools')!;
  const confirm = routeTools(createHrTools(confirmHost, dispatch), confirmHost).find(tool => tool.name === 'tools')!;
  const args = { action: 'roster_import', items: [item, { ...item, name: 'Second Employee' }] };
  const confirmation_message = `Confirm HR employees.roster_import (2): ${randomUUID()}`;
  dispatch.mockResolvedValueOnce({ count: 2, confirmation_message });
  expect(await preview.execute({ action: 'call', name: employees.name, args: JSON.stringify(args) })).toMatchObject({ success: true, result: { applied: false, confirmation_message } });
  dispatch.mockResolvedValueOnce({ results: [{ outcome: 'existing' }, { outcome: 'created' }] });
  expect(await confirm.execute({ action: 'call', name: employees.name, args: JSON.stringify({ action: args.action, apply: true }) })).toMatchObject({ success: true, result: { applied: true, counts: { existing: 1, created: 1 } } });
  expect(dispatch.mock.calls).toEqual([[host, 'employees.roster_import', args.items, false], [confirmHost, 'employees.roster_import', null, true]]);
});

it('publishes only bounded page counts, enum counts and fixed screen paths across the routed boundary', async () => {
  const router = routeTools(tools, host).find(tool => tool.name === 'tools')!;
  const id = randomUUID(), employeeId = randomUUID(), locationId = randomUUID(), requestedAt = '2026-11-30T10:37:21Z';
  const cases = [
    ['hr_employees', { action: 'list', items: [{}] }, [{ rows: [{ id, employment_active: true, location_id: locationId, manager_id: employeeId, needs_reassignment: false }] }], '/organization-chart', 1, {}],
    ['hr_contracts', { action: 'list', items: [{}] }, [{ page_count: 14 }], '/hr/contracts', 14, {}],
    ['hr_contracts', { action: 'assign_template', apply: true }, [{ contract_id: id }], '/hr/contracts', 1, {}],
    ['hr_attendance', { action: 'open_shifts', items: [{}] }, [{ rows: [{ employee_id: employeeId, location_id: locationId, opened_at: requestedAt, time_zone: 'UTC', punch_id: id }], has_more: false }], '/attendance', 1, {}],
    ['hr_corrections', { action: 'list', items: [{}] }, [{ rows: [{ id, employeeId, locationId, requestedAt, proposedAt: requestedAt, originalAt: requestedAt, action: 'in', punchId: id, status: 'approved', canReview: false }], has_more: false }], '/attendance/corrections', 1, {}],
    ['hr_corrections', { action: 'review', apply: true }, [{ id, status: 'pending_adjustment' }], '/attendance/corrections', 1, { counts: { pending_adjustment: 1 } }],
  ] as const;
  for (const [name, args, results, details_screen, count, extra] of cases) {
    dispatch.mockResolvedValueOnce({ results });
    const reply = await router.execute({ action: 'call', name, args: JSON.stringify(args) });
    expect(reply.result).toEqual({ success: true, applied: 'apply' in args, operation: `${name.slice(3)}.${args.action}`, count, details_screen, ...extra });
    for (const privateValue of [id, employeeId, locationId, requestedAt]) expect(JSON.stringify(reply)).not.toContain(privateValue);
  }
});