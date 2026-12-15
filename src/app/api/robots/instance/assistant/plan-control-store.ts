import { z } from 'zod';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import type { RequirementCommandSource } from '@/lib/services/requirement-command';

const uuid = z.string().uuid();
const RPC_TIMEOUT_MS = 10_000;
const identity = z.object({ siteId: uuid, instanceId: uuid, userId: uuid, actionId: uuid }).strict();
const transitions = {
  start: ['start_requested'], pause: ['paused', 'already_paused'], cancel: ['cancelled', 'already_cancelled'],
} as const;
export type PlanControlCommand = keyof typeof transitions;
type Accepted = typeof transitions[PlanControlCommand][number];
const refusals = ['denied', 'busy', 'not_runnable', 'conflict'] as const;
type Outcome = Accepted | typeof refusals[number];

function scopeArgs(source: RequirementCommandSource) {
  return { p_site_id: source.siteId, p_instance_id: source.instanceId, p_user_id: source.userId, p_action_id: source.actionId };
}

const messages: Record<Outcome, string> = {
  start_requested: 'Start or resumption requested for this plan in the current turn. No step completion is confirmed.',
  paused: 'The plan is paused. Completed work and checkpoints were preserved.',
  already_paused: 'The plan was already paused.',
  cancelled: 'The plan and its unfinished steps were cancelled. Previously completed work was preserved.',
  already_cancelled: 'The plan was already cancelled.',
  denied: 'This plan cannot be controlled by this conversation.',
  busy: 'Execution or an external effect may still be in progress. Nothing was changed. Check its status before acting again.',
  not_runnable: 'The plan is not eligible for that transition. Nothing was changed.',
  conflict: 'The action or plan changed, or this turn already requested another operation. Nothing new was started.',
};

const unknown = () => ({ success: false as const, outcome: 'unconfirmed' as const, code: 'TOOL_OUTCOME_UNKNOWN',
  automatic_retry: false, message: 'No matching plan control receipt could be verified. Inspect the plan status; do not repeat the operation or report success.' });

function acceptedReceipt(data: { outcome?: unknown; plan_id?: unknown } | null, planId: string, command: PlanControlCommand) {
  if (data?.plan_id !== planId || typeof data.outcome !== 'string' ||
      !(transitions[command] as readonly string[]).includes(data.outcome)) return undefined;
  const outcome = data.outcome as Accepted;
  return { success: true as const, outcome, plan_id: planId, message: messages[outcome] };
}

async function readReceipt(source: RequirementCommandSource, planId: string, command: PlanControlCommand) {
  try {
    const { data, error } = await supabaseAdmin.rpc('read_assistant_plan_control', scopeArgs(source)).abortSignal(AbortSignal.timeout(RPC_TIMEOUT_MS));
    return error ? undefined : acceptedReceipt(data, planId, command);
  } catch { return undefined; }
}

/** The host has admitted this action. The service-only RPC independently checks
 * the current actor, grants, ownership and execution state while serializing the change. */
export async function controlAssistantPlan(source: RequirementCommandSource, planId: string, command: PlanControlCommand) {
  if (!identity.safeParse(source).success || !uuid.safeParse(planId).success || !Object.hasOwn(transitions, command)) {
    return { success: false as const, outcome: 'denied' as const, message: messages.denied };
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('control_assistant_instance_plan', {
      ...scopeArgs(source), p_plan_id: planId, p_command: command,
    }).abortSignal(AbortSignal.timeout(RPC_TIMEOUT_MS));
    if (!error && data && typeof data.outcome === 'string') {
      if ((refusals as readonly string[]).includes(data.outcome)) {
        const outcome = data.outcome as typeof refusals[number];
        return { success: false as const, outcome, message: messages[outcome] };
      }
      const receipt = acceptedReceipt(data, planId, command);
      if (receipt) return receipt;
    }
  } catch { /* A lost response is not evidence that the write failed. */ }
  // One read, never another mutation. The RPC binds the receipt to this exact Ask action.
  return (await readReceipt(source, planId, command)) ?? unknown();
}

/** The durable workflow must recheck the exact start, independently of model
 * output, before handing off to any executor. A missing migration fails closed. */
export async function confirmedPlanControlStart(source: RequirementCommandSource, planId: string): Promise<boolean> {
  if (!identity.safeParse(source).success || !uuid.safeParse(planId).success) return false;
  return !!(await readReceipt(source, planId, 'start'));
}