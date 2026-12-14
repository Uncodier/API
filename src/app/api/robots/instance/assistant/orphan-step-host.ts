import type { AssistantExecutionBoundary } from '@/lib/services/robot-instance/assistant-execution-boundary';
import type { AssistantContext } from './types';
import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';

// Process-local admission. Never serialize callbacks, claim or lock into a model payload.
const guards = new WeakMap<AssistantContext, () => Promise<void>>();
export function attachOrphanStepHost(context: AssistantContext, check: () => Promise<void>) { guards.set(context, check); }
export function orphanStepGuard(context: AssistantContext) { return guards.get(context); }

const reads = new Set(['plan_result', 'webSearch', 'skill_lookup', 'instance_history']);
const actions: Record<string, string[]> = { record: ['list', 'create', 'update'], record_category: ['list'] };

/** Narrow native tools before the generic discovery router captures its catalog.
 * Preserve the canonical screen/actor guards and reject ambiguous record writes
 * even if the generic router turns an exception into a model-visible error.
 */
export function orphanToolPolicy(check: () => Promise<void>) {
  let writeUnconfirmed = false;
  function assertConfirmed() { if (writeUnconfirmed) throw new Error('Orphan record write requires reconciliation'); }
  function decorate(tools: RoutedTool[]): RoutedTool[] {
    return tools.filter(t => reads.has(t.name) || Object.hasOwn(actions, t.name)).map(tool => {
      const allowed = actions[tool.name];
      return { ...tool, ...(tool.name === 'record' && { description: 'List records or create or update one record at a time. Bulk actions are unavailable in unattended plans.' }),
        ...(allowed && { parameters: { ...tool.parameters, properties: { ...tool.parameters.properties,
        action: { type: 'string', enum: allowed } } } }), execute: async (args: any) => {
        await check();
        assertConfirmed();
        if (allowed && !allowed.includes(args?.action)) throw new Error('Action unavailable to unattended plan');
        const writes = tool.name === 'record' && args.action !== 'list';
        if (writes) writeUnconfirmed = true;
        const reply = await tool.execute(args);
        if (writes && reply?.success === true) writeUnconfirmed = false;
        return reply;
      } };
    });
  }
  // The canonical executor can retry a provider admission internally. Recheck
  // each actual dispatch as well as each tool; retain canonical site billing.
  const boundary: AssistantExecutionBoundary = {
    beforeModel: check, onModelMessage: check,
    async executeTool(_call, execute) { await check(); assertConfirmed(); return execute(); },
    async afterTurn() { assertConfirmed(); await check(); },
  };
  return { decorate, assertConfirmed, boundary };
}
