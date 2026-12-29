import { z } from 'zod';

export type AgentHost = 'chat' | 'support' | 'sales' | 'cmo' | 'voice';
export type AgentScope = { siteId: string; agentId: string };
export type Assignment = { tool_name: string; active: boolean; initial_scope: boolean };
export type Change = { name: string; active: boolean };
const uuid = z.string().uuid();

export async function readAssignments({ siteId, agentId }: AgentScope, runtime = false): Promise<Assignment[]> {
  const { supabaseAdmin } = await import('@/lib/database/supabase-client');
  // Admins may configure an inactive profile; the same profile must not execute.
  const table = supabaseAdmin.from('agent_mcp_tools');
  const query = runtime
    ? table.select('tool_name,active,initial_scope,agents!inner(status)').eq('agents.status', 'active').eq('active', true)
    : table.select('tool_name,active,initial_scope');
  query.eq('site_id', siteId).eq('agent_id', agentId);
  const { data, error } = await query.abortSignal(AbortSignal.timeout(5000));
  if (error || !Array.isArray(data)) throw new Error('Tool assignments unavailable');
  return data;
}

// One statement: a mixed batch cannot leave a partially updated configuration.
export async function writeAssignments({ siteId, agentId }: AgentScope, actor: string, changes: Change[]) {
  const { supabaseAdmin } = await import('@/lib/database/supabase-client');
  const now = new Date().toISOString();
  const { error } = await supabaseAdmin.from('agent_mcp_tools').upsert(changes.map(({ name, active }) => ({
    site_id: siteId, agent_id: agentId, tool_name: name, active, initial_scope: false,
    updated_at: now, updated_by: actor,
  })), { onConflict: 'site_id,agent_id,tool_name' }).abortSignal(AbortSignal.timeout(5000));
  if (error) throw new Error('Tool assignments could not be saved');
}

export async function activeAssignments(scope: AgentScope, host: AgentHost): Promise<Set<string>> {
  if (!uuid.safeParse(scope.siteId).success || !uuid.safeParse(scope.agentId).success) return new Set();
  const rows = await readAssignments(scope, true);
  return new Set(rows.filter(row => row.active === true &&
    (row.initial_scope === false || host === 'chat' || host === 'support' || host === 'voice'))
    .map(row => row.tool_name));
}