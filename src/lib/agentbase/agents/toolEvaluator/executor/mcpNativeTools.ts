/**
 * Maps Customer Support / Composio action names to in-process MCP tools.
 * Native assistantProtocol.execute() must win over the Composio v2 fallback
 * (which 410s on internal names like "calendars" and "reservations").
 */

import { messageNativeDefinitions, supportNativeDefinitions } from '@/lib/services/customer-support-tool-catalog';

let supportNames: Set<string> | undefined;

const MCP_NATIVE_ALIASES: Record<string, string> = {
  calendar: 'calendars',
  reservation: 'reservations',
  reservation_schedule: 'reservation_schedules',
  calendar_block: 'block_calendar_time',
  calendar_blocks: 'block_calendar_time',
  promotion: 'promotions',
  skillLookup: 'skill_lookup',
};

export function resolveMcpNativeToolName(toolName: string): string | null {
  const key = String(toolName || '').trim();
  if (!key) return null;
  supportNames ??= new Set(messageNativeDefinitions().map(tool => tool.name));
  const name = Object.hasOwn(MCP_NATIVE_ALIASES, key) ? MCP_NATIVE_ALIASES[key] : key;
  return supportNames.has(name) ? name : null;
}

export function hasMcpNativeTool(toolName: string): boolean {
  return resolveMcpNativeToolName(toolName) !== null;
}

export function resolveDottedMcpCall(
  toolName: string,
  args: Record<string, any> = {}
): { name: string; args: Record<string, any> } | null {
  const key = String(toolName || '').trim();
  if (!key.includes('.')) return null;
  const parts = key.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const resolved = resolveMcpNativeToolName(parts[0]);
  if (!resolved) return null;
  const nextArgs = { ...args };
  if (!nextArgs.action) nextArgs.action = parts[1];
  return { name: resolved, args: nextArgs };
}

export async function executeMcpNativeTool(toolName: string, args: any = {}): Promise<any> {
  const resolved = resolveMcpNativeToolName(toolName);
  if (!resolved) {
    throw new Error(`No MCP mapping for tool "${toolName}"`);
  }

  const siteId = typeof args?.site_id === 'string' ? args.site_id : undefined;
  const tool = supportNativeDefinitions(siteId).find(candidate => candidate.name === resolved);
  if (!tool?.execute) throw new Error('MCP tool unavailable');

  console.log(`[ToolExecutor] Routing "${toolName}" to MCP tool "${tool.name}"`);
  return tool.execute(args);
}
