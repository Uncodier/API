import { randomUUID } from 'node:crypto';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { catalogCommerceTool } from '../../catalog_commerce/assistantProtocol';
import { calendarsTool } from '../../calendars/assistantProtocol';
import { reservationsTool } from '../../reservations/assistantProtocol';
import { leadsTool } from '../../leads/assistantProtocol';
import { purchaseItemsTool } from '../../purchase_items/assistantProtocol';
import { requirementStatusTool } from '../../requirement_status/assistantProtocol';
import { routeTools, toolsRouterTool, type RoutedTool } from '../assistantProtocol';

jest.mock('@/app/api/agents/tools/utils/fetch-helper', () => ({ fetchApiTool: jest.fn() }));
jest.mock('../../leads/get/core', () => ({ getLeadCore: jest.fn() }));
jest.mock('@/lib/tools/requirement-status-core', () => ({}));
jest.mock('@/lib/services/embeddings-service', () => ({ EmbeddingsService: {} }));
jest.mock('../screen-access', () => ({
  ...jest.requireActual('../screen-access'),
  loadToolScreenAccess: async () => ({ isAdmin: false, blockedScreens: [] }),
  guardToolScreen: (tool: RoutedTool) => tool,
}));

const site = randomUUID(), id = randomUUID();
const sdk = new AjvJsonSchemaValidator();
const examples: [RoutedTool, object, object, string][] = [
  [leadsTool(site), { action: 'create', name: 'Example' }, { email: 'lead@example.test' }, 'email'],
  [leadsTool(site), { action: 'qualify', status: 'qualified' }, { phone: '123' }, 'choice'],
  [catalogCommerceTool(site), { action: 'create' }, { name: 'Product' }, 'name'],
  [catalogCommerceTool(site), { action: 'create', resource: 'item_spec', name: 'Size' }, { category_id: id }, 'category_id'],
  [catalogCommerceTool(site), { action: 'get', resource: 'catalog_item_spec', catalog_item_id: id }, { item_spec_id: id }, 'item_spec_id'],
  [catalogCommerceTool(site), { action: 'update' }, { id }, 'id'],
  [purchaseItemsTool(site), { action: 'list' }, { purchase_id: id }, 'purchase_id'],
  [reservationsTool(site), { action: 'get' }, { reservation_id: id }, 'choice'],
  [reservationsTool(site), { action: 'get_available_slots', catalog_item_id: id, from_date: '2026-12-19' }, { to_date: '2026-12-20' }, 'to_date'],
  [calendarsTool(site), { action: 'update_member_calendar', query: 'Taylor' }, { enabled: false }, 'choice'],
];

test.each(examples)('discovery and preflight agree for action-specific requirements %#', async (tool, incomplete, fields, missing) => {
  const execute = jest.fn(async () => ({ success: true }));
  const router = toolsRouterTool([{ ...tool, execute }]);
  const description = await router.execute({ action: 'describe', name: tool.name });
  expect(description.success).toBe(true);
  const { parameters } = description;
  const validate = sdk.getValidator(parameters);
  const call = (args: unknown) => router.execute({ action: 'call', name: tool.name, args });
  expect(validate(incomplete).valid).toBe(false);
  const output = await call(incomplete);
  expect(output).toMatchObject({ success: false, code: 'INVALID_TOOL_ARGUMENTS', executed: false, effectStarted: false,
    argument_issue: missing === 'choice' ? { rule: 'choice' } : { rule: 'required', path: `arguments.${missing}` },
    recovery: { action: 'fix_arguments' } });
  expect(execute).not.toHaveBeenCalled();
  const complete = { ...incomplete, ...fields };
  expect(validate(complete).valid).toBe(true);
  expect(await call(complete)).toMatchObject({ success: true });
  expect(execute.mock.calls).toEqual([[complete]]);
});

test('direct tools enforce an implicit create but never require write fields on a read-only host', async () => {
  const execute = jest.fn(async () => ({ success: true }));
  const [writer] = routeTools([{ ...requirementStatusTool(site), execute }]);
  const [reader] = routeTools([{ ...requirementStatusTool(site, undefined, { readOnly: true }), execute }]);
  const args = { requirement_id: id };
  expect(await writer.execute(args)).toMatchObject({ executed: false, argument_issue: { path: 'arguments.stage' } });
  expect(await reader.execute(args)).toMatchObject({ success: true });
  expect(execute.mock.calls).toEqual([[args]]);
});