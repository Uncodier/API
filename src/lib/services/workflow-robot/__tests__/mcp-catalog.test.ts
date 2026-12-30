import { jest } from '@jest/globals';
import { NextResponse } from 'next/server';
import { loadRuntimeModule } from '@/lib/custom-automation/test-helpers/load-runtime-module';
import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';
import mapping from '@/app/api/agents/tools/router/tool-screen-map.json' with { type: 'json' };
import { createProcurementTools } from '@/lib/procurement/tools';
import { procurementSchemas } from '@/lib/procurement/schemas';
import { listMcpCatalog, pickerDefinitions } from '../mcp-catalog';

const execute = jest.fn(() => { throw new Error('Catalog projection must not dispatch'); });
function definition(name: string, actions: unknown[] = []): RoutedTool {
  return { name, description: 'Not public metadata', execute,
    parameters: { type: 'object', properties: { action: { enum: actions } } } };
}

it('adds ordinary native tools outside workflow categories, without inventing definitions or actions', () => {
  const catalog = listMcpCatalog([
    definition('webSearch'), definition('skill_lookup', ['list', 'search', 'get']),
    definition('requirements', ['create', 'list', 'update']), definition('record', ['get', 'list']),
    definition('leads', ['update', 1, 'list']), definition('new_tool'), definition('__proto__'),
    definition('update_repo', ['execute']), definition('list_site_secrets'),
  ]);
  expect(catalog.map(({ relevantScreens: _relevance, ...metadata }) => metadata)).toStrictEqual([
    { name: 'leads', label: 'Leads', actions: ['update', 'list'], screenPolicy: { screens: ['leads'] } },
    { name: 'list_site_secrets', label: 'List Site Secrets', actions: [],
      screenPolicy: { screens: ['applicationsSecrets'], adminOnly: true } },
    { name: 'record', label: 'Record', actions: ['get', 'list'], screenPolicy: { screens: ['records'], siteOwnerOnly: true } },
    { name: 'requirements', label: 'Requirements', actions: ['create', 'list', 'update'], screenPolicy: { screens: ['requirements'] } },
    { name: 'skill_lookup', label: 'Skill Lookup', actions: ['list', 'search', 'get'], screenPolicy: { screens: ['skills'] } },
    { name: 'update_repo', label: 'Update Repo', actions: ['execute'] },
    { name: 'webSearch', label: 'Web Search', actions: [] },
  ]);
  expect(execute).not.toHaveBeenCalled();
});

it('returns all required screen IDs in router order without sharing a mutable authorization array', () => {
  const [report] = listMcpCatalog([definition('report', ['count', 'list'])]);
  expect(report.screenPolicy).toStrictEqual({ screens: mapping.tools.report.screens });
  expect(report.screenPolicy!.screens).not.toBe(mapping.tools.report.screens);
  expect(report.relevantScreens).toContain('reportPerformance');
  expect(report.screenPolicy!.screens).not.toContain('reportPerformance');
});

it('projects discovery placement independently from access or the existence of a native definition', () => {
  const catalog = listMcpCatalog(['copywriting', 'catalog_commerce', 'categories', 'sales_order', 'write_on_canvas'].map(name => definition(name)));
  expect(catalog.find(t => t.name === 'copywriting')).toMatchObject({ relevantScreens: expect.arrayContaining(['copywriting']), screenPolicy: { screens: ['content'] } });
  expect(catalog.find(t => t.name === 'catalog_commerce')).toMatchObject({ relevantScreens: expect.arrayContaining(['modifierGroups']), screenPolicy: { screens: ['catalog'] } });
  expect(catalog.find(t => t.name === 'categories')).toMatchObject({ relevantScreens: ['catalog'], screenPolicy: { screens: ['content'] } });
  expect(catalog.find(t => t.name === 'sales_order')?.relevantScreens).toEqual([]);
  expect(catalog.find(t => t.name === 'write_on_canvas')?.relevantScreens).toBeUndefined();
});

it('projects the procurement SQL manager requirement even for reads, but not for legacy bills', () => {
  const tools = createProcurementTools({ siteId: 'workflow-catalog' }, { rpc: execute });
  const catalog = listMcpCatalog([...tools, definition('purchases'), definition('purchase_items')]);
  for (const name of Object.keys(procurementSchemas) as (keyof typeof procurementSchemas)[]) {
    expect(catalog.find(tool => tool.name === name)).toMatchObject({
      actions: Object.keys(procurementSchemas[name]),
      screenPolicy: { screens: mapping.tools[name].screens, adminOnly: true },
    });
  }
  expect(execute).not.toHaveBeenCalled();
  for (const name of ['purchases', 'purchase_items']) {
    expect(catalog.find(tool => tool.name === name)?.screenPolicy).toStrictEqual({ screens: ['bills'] });
  }
});

it('does not advertise private, host-only or unmapped tools as ordinary Ask even when supplied a definition', () => {
  const names = ['external_skill_lookup', 'activate_coding_agents', 'use_composio_tools', 'connector_gateway',
    'connector:example:SEARCH', 'read_screen_context', 'read_canvas', 'list_canvases', 'write_on_canvas', 'verify_canvas_revision',
    'start_plan', 'pause_plan', 'cancel_plan', 'instance_history', 'plan_result', 'read_session_history',
    'leads_bulk_operations', 'hr_employees', 'harness_inspect', 'sandbox_run_command', 'constructor'];
  const catalog = listMcpCatalog(names.map(name => definition(name)));
  expect(catalog.filter(tool => tool.screenPolicy)).toEqual([]);
  expect(catalog.map(tool => tool.name)).not.toContain('external_skill_lookup');
  expect(listMcpCatalog([])).toEqual([]);
});

it('serves metadata from the unbound catalog, without supplying an actor, instance session or custom tools', async () => {
  const getAssistantToolDefinitions = jest.fn(() => [
    definition('deliver_file', ['read']), definition('update_repo', ['execute']), definition('external_skill_lookup'),
  ]);
  const { GET } = loadRuntimeModule<typeof import('@/app/api/workflows/mcp-catalog/route')>(
    'src/app/api/workflows/mcp-catalog/route.ts', {
      'next/server': { NextResponse },
      '@/app/api/robots/instance/assistant/utils': { getAssistantToolDefinitions },
      '@/lib/services/workflow-robot/mcp-catalog': { listMcpCatalog, pickerDefinitions },
    });
  const response = await GET();
  expect(getAssistantToolDefinitions.mock.calls).toEqual([['workflow-catalog', undefined, 'workflow-catalog']]);
  expect(response.status).toBe(200);
  expect(await response.json()).toStrictEqual({ success: true, tools: [
    { name: 'deliver_file', label: 'Deliver File', actions: ['read'], screenPolicy: { screens: ['assets'] }, relevantScreens: ['assets'] },
    { name: 'update_repo', label: 'Update Repo', actions: ['execute'] },
  ] });
  expect(execute).not.toHaveBeenCalled();
});
