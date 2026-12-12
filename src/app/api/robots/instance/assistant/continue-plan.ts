import { assistantUserDatabase } from '@/lib/security/assistant-instance-access';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export function isPlanContinueCommand(text: string): boolean {
  return text.length <= 80 && /^(?:(?:contin[uú]a|continuar|reanuda|reanudar)(?: el plan)?|(?:continue|resume)(?: the plan)?)[.!]?$/i.test(text.trim());
}

function object(value: unknown): Record<string, any> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : undefined;
}
function json(value: unknown) {
  if (typeof value !== 'string') return object(value);
  if (value.length > 2 * 1024 * 1024) return;
  try { return object(JSON.parse(value)); } catch { return; }
}

/** Only a matched native tool call and its successful receipt from the last trusted
 * action are evidence. A pending plan, a list result or assistant prose is not. */
export function priorPlanTarget(value: unknown, actor: string): string | undefined {
  const row = object(value);
  if (!row || row.user_id !== actor || row.source !== 'assistant_route' || row.status !== 'completed' ||
      row.node || row.selected_account || row.restricted || row.uncertain || row.conversation_only || row.settled || row.caller !== 'interactive') return;
  if (row.mode === 'harness' && row.kind === 'plan' && typeof row.waiting === 'string' && uuid.test(row.waiting)) return row.waiting;
  if (!Array.isArray(row.messages) || !(row.mode === 'direct' || (row.mode === 'harness' && row.kind === 'plan'))) return;
  const calls = new Map<string, Record<string, any>>();
  const targets = new Set<string>();
  for (const message of row.messages) {
    if (message?.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        if (typeof call?.id !== 'string' || call.function?.name !== 'instance_plan') continue;
        const args = json(call.function.arguments);
        if (args) calls.set(call.id, args);
      }
    } else if (message?.role === 'tool' && message.name === 'instance_plan') {
      const args = calls.get(message.tool_call_id);
      calls.delete(message.tool_call_id);
      if (!args) continue;
      const receipt = json(message.content);
      const id = receipt?.data?.id;
      if (receipt?.success !== true || typeof id !== 'string' || !uuid.test(id)) continue;
      if ((row.mode === 'harness' && args.action === 'create' && !args.is_template) ||
          (args.action === 'execute_step' && args.step_status === 'completed' && args.plan_id === id && receipt.execution_started === false)) targets.add(id);
    }
  }
  return targets.size === 1 ? [...targets][0] : undefined;
}

/** Called after instance authorization. Never walk back past an unrelated turn
 * or select the newest plan. Keep all checkpoint data out of the workflow input. */
export async function resolveContinuePlan(request: Request, siteId: string, instanceId: string, userId: string) {
  const db = assistantUserDatabase(request);
  const r = 'details->assistant_recovery';
  const projection = ['user_id','status:details->>status','source:details->>prompt_source',`mode:${r}->execution->>executionMode`,
    'node:details->>instance_node_id', `kind:${r}->>inFlightKind`, `caller:${r}->execution->>callerSource`,
    `selected_account:${r}->execution->>connectorIdHint`, `waiting:${r}->>waitingPlanId`,
    `restricted:${r}->>restrictedTurnEvidence`, `uncertain:${r}->>uncertainToolEffect`, `settled:${r}->>settledRecovery`,
    `conversation_only:${r}->>conversationOnly`, `messages:${r}->messages`].join(',');
  const { data, error } = await db.from('instance_logs').select(projection).eq('site_id', siteId).eq('instance_id', instanceId)
    .eq('log_type','user_action').eq('trusted_user_action',true).order('created_at',{ascending:false})
    .order('id',{ascending:false}).limit(1).abortSignal(AbortSignal.timeout(5000)).maybeSingle();
  if (error) throw new Error('Plan continuation lookup unavailable');
  return priorPlanTarget(data, userId);
}
