import { boundMemberActor, pendingMemberActor, hasMemberSession } from '@/lib/connectors/channel-command';
import { activeAssignments, type AgentHost } from './mcp-assignments';
import { memberDefinitions, memberOnly, requiresWorkspaceAdmin } from './mcp-catalog';
import { hasMcpNativeTool, resolveMcpNativeToolName } from '@/lib/agentbase/agents/toolEvaluator/executor/mcpNativeTools';
import { messageNativeDefinitions } from '../customer-support-tool-catalog';
import { getCommerceReservationsPolicy, getCustomerSupportPolicies } from '@/app/api/agents/customerSupport/support-policies';
import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';
import { isChannelConnectorDefinition } from '@/lib/connectors/channel-tool-names';

type Host = Exclude<AgentHost, 'voice'>;
type Message = { site_id?: string; agent_id?: string; user_id?: string; tools?: any[]; context?: string; description?: string };
function getName(tool: any): string {
  const value = tool?.function?.name ?? tool?.name;
  return typeof value === 'string' ? value.trim() : '';
}
const denied = () => new Error('Tool unavailable in this conversation.');

async function allowedNames(siteId: string, agentId: string, host: Host, command: object | string, member?: string) {
  const active = await activeAssignments({ siteId, agentId }, host);
  if (!member) return new Set([...active].filter(name => !memberOnly(name)));
  const { loadToolScreenAccess, canUseToolScreen } = await import('@/app/api/agents/tools/router/screen-access');
  const access = await loadToolScreenAccess({ siteId, userId: member });
  return new Set([...active].filter(name => access && canUseToolScreen(name, access) &&
    (!requiresWorkspaceAdmin(name) || (access.isAdmin && hasMemberSession(command))) &&
    (name !== 'companies' || canUseToolScreen('leads', access))));
}

/** Run after connector admission and before persistence. Only schemas cross the command boundary. */
export async function configureMessageTools(command: Message, host: Host) {
  const { site_id: siteId, agent_id: agentId } = command;
  const original = command.tools ?? [];
  const internal = original.filter(tool => {
    const name = getName(tool);
    // Message hosts only retain their internal actions and connector gateways.
    // Never import an arbitrary native schema from legacy configuration.tools.
    return isChannelConnectorDefinition(tool) || ((host === 'cmo' || /^[A-Z][A-Z0-9_]*$/.test(name))
      && name !== 'tools' && !memberOnly(name) && !hasMcpNativeTool(name));
  });
  command.tools = internal;
  const offered = new Set<string>();
  if (siteId && agentId) {
    try {
      const actor = await pendingMemberActor(command);
      if (actor && actor !== command.user_id) throw denied();
      const member = actor;
      if (member || host === 'support' || host === 'chat') {
        const active = await allowedNames(siteId, agentId, host, command, member);
        const definitions = messageNativeDefinitions(siteId);
        const extras = member && [...active].some(memberOnly)
          ? (await memberDefinitions(siteId, member)).filter(tool => active.has(tool.name)) : [];
        // Keep the original channel tools direct. Bound the extra schema cost;
        // the router only ever receives the permitted private subset.
        if (member && (extras.length > 4 || extras.some(t => requiresWorkspaceAdmin(t.name)))) {
          const { toolsRouterTool } = await import('@/app/api/agents/tools/router/assistantProtocol');
          const { parameters } = toolsRouterTool(extras as RoutedTool[], { siteId, userId: member });
          const names = extras.map(t => t.name);
          internal.push({ type: 'function', function: { name: 'tools', parameters,
            description: `Private workspace tools: ${names.join(', ')}. List or search, describe, then call with JSON-encoded args.` },
            agent_mcp_host: host, agent_mcp_private: true, agent_mcp_names: names });
        } else definitions.push(...extras);
        for (const { name, description, parameters } of definitions) {
          if (!active.has(name) || offered.has(name)) continue;
          offered.add(name);
          internal.push({ type: 'function', function: { name, description, parameters }, agent_mcp_host: host,
            agent_mcp_private: Boolean(member) });
        }
      }
    } catch {
      // A failed lookup must not restore the old hard-coded baseline.
      console.warn('[AgentTools] Conversation tool access unavailable');
    }
  }
  if (host === 'chat' || host === 'support') {
    if (offered.has('skill_lookup')) command.description = (command.description ?? '') + ' For complex requests, look up relevant skills first.';
    const policy = host === 'chat' ? getCommerceReservationsPolicy(offered) : getCustomerSupportPolicies(offered);
    command.context = (command.context ?? '') + policy;
  }
}

/** The saved schema is an upper bound, never authority. Re-read the assignment
 * and the private request binding before every call (including worker replay). */
export async function executeAssignedTool(commandId: string | undefined, siteId: string | undefined,
  rawName: string, args: Record<string, unknown>) {
  if (!commandId || !siteId) throw denied();
  const { supabaseAdmin } = await import('@/lib/database/supabase-client');
  const { data: row, error } = await supabaseAdmin.from('commands').select('site_id,agent_id,user_id,tools')
    .eq('id', commandId).eq('site_id', siteId).eq('task', 'create message').abortSignal(AbortSignal.timeout(5000)).maybeSingle();
  const name = resolveMcpNativeToolName(rawName) ?? rawName;
  if (error || !row?.agent_id || row.site_id !== siteId || !Array.isArray(row.tools)) throw denied();
  const entry = row.tools.find((tool: any) => getName(tool) === name);
  const host = entry?.agent_mcp_host;
  if (!['chat', 'support', 'sales', 'cmo'].includes(host)) throw denied();
  const member = await boundMemberActor(commandId, siteId, row.agent_id);
  if ((member && member !== row.user_id) || (!member && (entry.agent_mcp_private !== false || memberOnly(name) || host === 'sales' || host === 'cmo'))) throw denied();
  const active = await allowedNames(siteId, row.agent_id, host, commandId, member);
  if (name === 'tools') {
    if (!member || !Array.isArray(entry.agent_mcp_names) || !args || !['list','search','describe','call'].includes(String(args.action))) throw denied();
    const current = (await memberDefinitions(siteId, member)).filter(t => active.has(t.name) && entry.agent_mcp_names.includes(t.name));
    if (!current.length || (args.name != null && !current.some(t => t.name === args.name))) throw denied();
    const { toolsRouterTool } = await import('@/app/api/agents/tools/router/assistantProtocol');
    const router = toolsRouterTool(current as RoutedTool[], { siteId, userId: member });
    return router.execute(args as Parameters<typeof router.execute>[0]);
  }
  // Expanded capabilities always use the native router's validation and scope guards.
  if (!active.has(name) || requiresWorkspaceAdmin(name)) throw denied();
  const definitions = member && memberOnly(name) ? await memberDefinitions(siteId, member) : messageNativeDefinitions(siteId);
  const tool = definitions.find(t => t.name === name);
  if (!tool?.execute || !args || Array.isArray(args) || typeof args !== 'object') throw denied();
  if (['site_id','siteId'].some(key => args[key] != null && args[key] !== siteId)) throw denied();
  if (memberOnly(name) && ['user_id','userId'].some(key => args[key] != null && args[key] !== member)) throw denied();
  const input = { ...args };
  if (name !== 'read_document' && name !== 'apply_for_job') {
    input.site_id = siteId;
    if (!memberOnly(name)) input.command_id = commandId;
  }
  return tool.execute(input);
}