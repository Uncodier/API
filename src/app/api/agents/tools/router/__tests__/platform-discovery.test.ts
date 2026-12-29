import { randomUUID } from 'node:crypto';
import { routeTools, toolsRouterTool, type RoutedTool } from '../assistantProtocol';
import { loadToolScreenAccess, ToolScreenAccessUnavailable } from '../screen-access';
import { EmbeddingsService } from '@/lib/services/embeddings-service';
import { requirementRecoveryPolicy } from '@/app/api/robots/instance/assistant/requirement-recovery-policy';

jest.mock('@/lib/services/embeddings-service', () => ({ EmbeddingsService: { generateEmbeddings: jest.fn() } }));
jest.mock('../screen-access', () => ({ ...jest.requireActual('../screen-access'), loadToolScreenAccess: jest.fn() }));
jest.mock('../tool-screen-map.json', () => {
  const original = jest.requireActual('../tool-screen-map.json');
  // A new first-party registration with a screen policy but no category, relevance or playbook.
  return { ...original, tools: { ...original.tools, dispatch_v2: { screens: ['shipments'] } } };
});

const member = { isAdmin: false, blockedScreens: [] as string[] };
const scope = { siteId: randomUUID(), userId: randomUUID() };
const access = jest.mocked(loadToolScreenAccess);
function definition(name: string, description = name) {
  return { name, description, parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list'] } } },
    execute: jest.fn(async () => ({ success: true })) };
}
function build(intent: string, blockedScreens: string[] = [], additions: RoutedTool[] = []) {
  const initial = { ...member, blockedScreens };
  access.mockResolvedValue(initial);
  const base = ['reservations', 'checkout', 'calendars', 'skill_lookup', 'catalog_commerce'].map(name => definition(name));
  return routeTools([...base, ...additions], scope,
    { intent, access: initial, skills: !blockedScreens.includes('skills') }).find(tool => tool.name === 'tools')!;
}
beforeEach(() => jest.clearAllMocks());

it('discovers a newly admitted uncategorized tool by business intent without dispatch or model calls', async () => {
  const secret = randomUUID();
  const added = definition('dispatch_v2', `Identify delayed deliveries. ${randomUUID()}`);
  const router = build(`Find delayed deliveries for ${secret}`, [], [added, definition('unknown_tool', 'delayed deliveries')]);
  expect(router.description).toContain('Candidate tools: dispatch_v2');
  expect(router.description).not.toContain('unknown_tool');
  expect(router.description).not.toContain(secret);
  expect(router.description.split('# MAKINARI.md')[1].length).toBeLessThan(2600);
  const result = await router.execute({ action: 'explore', query: 'delayed deliveries' });
  expect(result.tools[0]).toEqual({ name: added.name, category: 'other', screens: [], actionHints: ['list'] });
  expect(JSON.stringify(result)).not.toContain(secret);
  expect(added.execute).not.toHaveBeenCalled();
  expect(EmbeddingsService.generateEmbeddings).not.toHaveBeenCalled();
  const name = result.tools[0].name;
  expect((await router.execute({ action: 'describe', name })).parameters).toEqual(added.parameters);
  await router.execute({ action: 'call', name, args: '{"action":"list"}' });
  expect(added.execute).toHaveBeenCalledTimes(1);
});

it('finds localized screens, related screens and bundled procedures', async () => {
  const router = build('Quiero automatizar las reservas de mi negocio');
  expect(router.parameters.properties.action.enum).toContain('explore');
  expect(router.description).toContain('Suggested screens: reservations');
  const result = await router.execute({ action: 'explore', screen: 'reservations' });
  expect(result.apps[0]).toMatchObject({ title: 'Reservations', questions: expect.arrayContaining([expect.any(String)]) });
  expect(result.apps[0].uiGuidance[0].answer).toContain('time zone');
  expect(result.relatedScreens).toEqual(expect.arrayContaining(['calendar', 'checkIn']));
  expect(result.suggestedSkills).toEqual(expect.arrayContaining(['makinari-commerce', 'makinari-platform']));
  expect(result.tools.map((t: RoutedTool) => t.name)).not.toContain('checkout');
  expect(requirementRecoveryPolicy('tools', { action: 'explore' }, new Map())).toBe('read');
});

it('matches new operations even when the tool description has not been updated', async () => {
  const added = definition('dispatch_v2', 'Dispatch');
  added.parameters.properties.action.enum.push('reconcile_overages');
  const router = build('reconcile overages', [], [added]);
  const result = await router.execute({ action: 'explore', query: 'reconcile overages' });
  expect(result.tools[0]).toMatchObject({ name: added.name, actionHints: ['list', 'reconcile_overages'] });
  expect(added.execute).not.toHaveBeenCalled();
});

it('does not inspect bound resources and stops exploration in a restricted view', async () => {
  const { BoundToolSet } = await import('../tool-routing-policy');
  const inspect = jest.fn(async () => []);
  let restricted = false;
  const set = new BoundToolSet('canvas', scope, inspect, { restricted: () => restricted, operation: () => 'read' });
  access.mockResolvedValue(member);
  const [router] = routeTools([definition('reservations'), set], scope, { access: member, skills: false });
  expect(await router.execute({ action: 'explore', screen: 'reservations' })).toMatchObject({ success: true });
  restricted = true;
  expect(await router.execute({ action: 'explore', screen: 'reservations' })).toMatchObject({ success: false });
  expect(inspect).not.toHaveBeenCalled();
});

it('rechecks permissions, including inherited blocks, without sharing another actor’s map', async () => {
  const router = build('reservas');
  const blocked = build('reservas', ['reservations', 'skills', 'recruitment', 'checkIn']);
  expect(blocked.description).not.toMatch(/reservations|hrOffers|makinari-platform/);
  expect(await router.execute({ action: 'explore', screen: 'reservations' })).toMatchObject({ apps: [], tools: [], suggestedSkills: [] });
  expect(JSON.stringify(await router.execute({ action: 'explore', query: 'schedule' }))).not.toContain('checkIn');
  access.mockResolvedValueOnce(null);
  expect(await router.execute({ action: 'explore', query: 'sales' })).toMatchObject({ success: false });
  access.mockRejectedValueOnce(new ToolScreenAccessUnavailable());
  expect(await router.execute({ action: 'explore', query: 'sales' })).toMatchObject({ code: 'TOOL_SCREEN_ACCESS_UNAVAILABLE' });
});

it('denies generic, connector and malformed exploration without narrowing existing list/search', async () => {
  const plain = toolsRouterTool([definition('reservations')], scope);
  expect(plain.parameters.properties.action.enum).not.toContain('explore');
  expect((await plain.execute({ action: 'explore', screen: 'reservations' })).success).toBe(false);
  const router = build('bookings');
  for (const input of [{}, { query: ' ' }, { screen: 'calendar', query: 'hi' }, { screen: 1 },
    { query: 'hi', tool_origin: 'provider' }, { query: 'sales', args: '{}' }]) {
    expect((await router.execute({ ...input, action: 'explore' })).success).toBe(false);
  }
  expect((await router.execute({ action: 'list' })).tools.map((t: RoutedTool) => t.name)).toContain('checkout');
});