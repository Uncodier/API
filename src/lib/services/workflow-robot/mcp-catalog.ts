import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';
import { TOOL_CATEGORIES } from '@/app/api/agents/tools/router/tool-categories';
import { ordinaryAskScreenPolicy, type CatalogScreenPolicy } from './mcp-catalog-screen-policy';
import { relevantScreensForTool } from '@/lib/tools/screen-relevance';

export interface McpCatalogEntry {
  name: string;
  label: string;
  actions: string[];
  screenPolicy?: CatalogScreenPolicy;
  relevantScreens?: string[];
}

interface ToolParameters {
  properties?: {
    action?: {
      enum?: unknown[];
    };
  };
}

export function actionValues(parameters: ToolParameters): string[] {
  const values = parameters.properties?.action?.enum;
  return Array.isArray(values)
    ? values.filter((value): value is string => typeof value === 'string')
    : [];
}

export function toolLabel(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const acronyms: Record<string, string> = {
    api: 'API',
    icp: 'ICP',
    id: 'ID',
    url: 'URL',
  };
  return words
    .map((word) => acronyms[word.toLowerCase()]
      || word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/** Both pickers must start from the same unbound definitions, never a live session. */
export function pickerDefinitions(factory: (site: string, actor: undefined, instance: string) => RoutedTool[]) {
  return factory('workflow-catalog', undefined, 'workflow-catalog');
}

/** Project the base native definitions, never a session's routed or injected tools. */
export function listMcpCatalog(tools: readonly RoutedTool[]): McpCatalogEntry[] {
  const entries: McpCatalogEntry[] = [];
  for (const tool of tools) {
    const screenPolicy = ordinaryAskScreenPolicy(tool.name);
    // Preserve the workflow picker, including legacy tools without a screen policy.
    if (!screenPolicy && !Object.hasOwn(TOOL_CATEGORIES, tool.name)) continue;
    entries.push({
      name: tool.name,
      label: toolLabel(tool.name),
      actions: actionValues(tool.parameters || {}),
      ...(screenPolicy && { screenPolicy, relevantScreens: relevantScreensForTool(tool.name) }),
    });
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}
