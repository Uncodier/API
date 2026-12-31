import { commandTools as salesTools } from '@/app/api/agents/sales/message/command-tools';
import { commandTools as marketingTools } from '@/app/api/agents/cmo/message/command-tools';
import { CHANNEL_REVIEW_TOOL, SUPPORT_CONNECTOR_TOOL } from '@/lib/connectors/channel-tool-names';
import { surfaces } from '@/lib/tools/business-policy';
import { buildCustomerSupportTools } from '../customer-support-tool-catalog';
import { toolLabel } from '../workflow-robot/mcp-catalog';

// Display inventory only. A host-specific name must never become an assignment
// or an executable definition just because it is visible in the editor.
export function managedTools(assignable: readonly { name: string }[]) {
  const assignedHere = new Set(assignable.map(tool => tool.name));
  const hosts = new Map<string, Set<string>>();
  function add(host: string, names: readonly string[]) {
    for (const name of names) {
      if (assignedHere.has(name)) continue;
      const owners = hosts.get(name) ?? new Set<string>();
      owners.add(host);
      hosts.set(name, owners);
    }
  }
  add('Workspace assistant', surfaces.business);
  add('Workspace assistant', surfaces.summary);
  add('Interactive sessions', surfaces.live);
  add('Canvas and screen tools', surfaces.resource);
  add('Plans and requirements', surfaces.lifecycle);
  add('Execution environment', surfaces.environment);
  add('Chat and Support', buildCustomerSupportTools().filter(tool => tool.async).map(tool => tool.function.name));
  add('Sales', salesTools().map(tool => tool.function.name));
  add('Marketing', marketingTools().map(tool => tool.name));
  add('Connectors', [CHANNEL_REVIEW_TOOL, SUPPORT_CONNECTOR_TOOL]);
  add('Voice', ['get_call_context']);
  return Array.from(hosts, ([name, owners]) => ({
    name, label: toolLabel(name).replace(/^Hr /, 'HR '), managedBy: [...owners].join(' · '),
  })).sort((a,b) => a.name.localeCompare(b.name));
}