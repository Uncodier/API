import mapping from '@/app/api/agents/tools/router/tool-screen-map.json';
import { categoryOf } from '@/app/api/agents/tools/router/tool-categories';
import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';
import type { CustomerSupportToolDefinition } from '../customer-support-tool-catalog';

// Screen access by itself never opts a tool into a delegated conversation.
const modes = new Map(Object.entries(mapping.tools).flatMap(([name, rule]) =>
  'agentAccess' in rule && (rule.agentAccess === 'list' || rule.agentAccess === 'search')
    ? [[name, rule.agentAccess] as const] : []));
export function memberOnly(name: string) { return modes.has(name); }

export async function memberDefinitions(siteId: string, userId: string): Promise<CustomerSupportToolDefinition[]> {
  const { getAssistantToolDefinitions } = await import('@/app/api/robots/instance/assistant/assistant-tools');
  const tools = getAssistantToolDefinitions(siteId, userId, 'default');
  const result: CustomerSupportToolDefinition[] = [];
  for (const definition of tools) {
    const { name } = definition;
    const mode = modes.get(name);
    if (!mode || typeof definition.execute !== 'function') continue;
    if (mode === 'search') {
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

export async function agentCatalog(siteId: string, userId: string) {
  const { supportNativeDefinitions } = await import('../customer-support-tool-catalog');
  const { actionValues, toolLabel } = await import('../workflow-robot/mcp-catalog');
  const tools = [...supportNativeDefinitions(siteId), ...await memberDefinitions(siteId, userId)];
  if (new Set(tools.map(t => t.name)).size !== tools.length) throw new Error('Duplicate agent tool');
  return tools.map(({ name, description, parameters }) => ({
    name, label: toolLabel(name), description, category: name === 'companies' ? 'crm' : categoryOf(name),
    actions: actionValues(parameters), memberOnly: memberOnly(name),
  })).sort((a, b) => a.label.localeCompare(b.label));
}