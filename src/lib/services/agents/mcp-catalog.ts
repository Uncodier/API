import mapping from '@/app/api/agents/tools/router/tool-screen-map.json';
import { categoryOf } from '@/app/api/agents/tools/router/tool-categories';
import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';
import type { CustomerSupportToolDefinition } from '../customer-support-tool-catalog';
import { hasMcpNativeTool } from '@/lib/agentbase/agents/toolEvaluator/executor/mcpNativeTools';
import { DEFAULT_MCP_INSTANCE_ID } from '@/lib/mcp/context';

// These are narrower member contracts, not the picker inventory.
const modes = new Map(Object.entries(mapping.tools).flatMap(([name, rule]) =>
  'agentAccess' in rule && (rule.agentAccess === 'list' || rule.agentAccess === 'search')
    ? [[name, rule.agentAccess] as const] : []));
export function memberOnly(name: string) {
  return Object.hasOwn(mapping.tools, name) && !hasMcpNativeTool(name);
}
export function requiresWorkspaceAdmin(name: string) { return memberOnly(name) && !modes.has(name); }

export async function memberDefinitions(siteId: string, userId: string): Promise<CustomerSupportToolDefinition[]> {
  const { getAssistantToolDefinitions } = await import('@/app/api/robots/instance/assistant/assistant-tools');
  const { listMcpCatalog } = await import('../workflow-robot/mcp-catalog');
  const tools = getAssistantToolDefinitions(siteId, userId, DEFAULT_MCP_INSTANCE_ID);
  const published = new Set(listMcpCatalog(tools).map(t => t.name));
  const result: CustomerSupportToolDefinition[] = [];
  for (const definition of tools) {
    const { name } = definition;
    const mode = modes.get(name);
    if (!published.has(name) || !memberOnly(name) || typeof definition.execute !== 'function') continue;
    if (mode !== 'list') {
      result.push(definition);
      continue;
    }
    // Global company records need the site-linked projection, never the general directory.
    const source = name === 'companies'
      ? (await import('@/app/api/agents/tools/companies/assistantProtocol')).companiesTool(siteId) as RoutedTool
      : definition;
    const properties = source.parameters?.properties;
    if (!Array.isArray(properties?.action?.enum) || !properties.action.enum.includes('list')) continue;
    const description = `Look up ${name} in this workspace. Read only; use action="list".`;
    result.push({ name, description, parameters: { ...source.parameters,
      properties: { ...properties, action: { type: 'string', enum: ['list'] } } },
      execute: args => {
        if (args.action !== 'list') throw new Error('Only lookup is available.');
        if (['site_id', 'siteId'].some(key => args[key] != null && args[key] !== siteId) ||
            ['user_id', 'userId'].some(key => args[key] != null && args[key] !== userId)) throw new Error('Invalid tool scope.');
        return source.execute({ ...args, site_id: siteId });
      },
    });
  }
  return result;
}

export async function agentCatalog() {
  const { getAssistantToolDefinitions } = await import('@/app/api/robots/instance/assistant/assistant-tools');
  const { supportNativeDefinitions } = await import('../customer-support-tool-catalog');
  const { listMcpCatalog, pickerDefinitions, actionValues, toolLabel } = await import('../workflow-robot/mcp-catalog');
  const definitions = pickerDefinitions(getAssistantToolDefinitions);
  const sources = new Map(definitions.map(t => [t.name, t]));
  const catalog = new Map(listMcpCatalog(definitions).map(({name, label, actions, screenPolicy}) => [name, {
    name, label, actions, description: sources.get(name)?.description ?? '', ownerOnly: !!screenPolicy?.siteOwnerOnly,
  }]));
  // Preserve native channel contracts, including any not yet in the workflow picker.
  for (const {name, description, parameters} of supportNativeDefinitions()) {
    catalog.set(name, {name, label: toolLabel(name), description, actions: actionValues(parameters), ownerOnly: false});
  }
  return Array.from(catalog.values(), tool => {
    const { name } = tool;
    const lookup = modes.get(name) === 'list';
    return { ...tool, category: name === 'companies' ? 'crm' : categoryOf(name),
      memberOnly: memberOnly(name), adminOnly: requiresWorkspaceAdmin(name),
      ...(lookup && { actions: ['list'], description: `Look up ${tool.label} in this workspace. Read only.` }),
    };
  }).sort((a,b) => a.name.localeCompare(b.name));
}