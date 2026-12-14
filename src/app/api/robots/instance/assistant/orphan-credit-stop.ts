import type { OrphanClaim } from '@/app/api/cron/orphan-plans/scope';
import { consumeAdmissionDenial } from '@/lib/services/robot-instance/assistant-inference-admission';
import type { AssistantContext } from './types';

/** A consumed checkpoint may be released ONLY for this turn's exact pre-effect denial. */
export async function saveDeniedOrphanTurn(error: unknown, context: AssistantContext, claim: OrphanClaim,
  step: any, messages: any[], previousTurns: number, save: (params: any, phase: string) => Promise<void>) {
  if (!consumeAdmissionDenial(context, error)) throw error;
  if (!messages.length) throw new Error('Missing pre-admission continuation history', { cause: error });
  try {
    await save({ plan_id: claim.plan_id, instance_id: claim.instance_id, site_id: claim.site_id,
      steps: [{ id: step.id, status: 'in_progress', completed_at: null,
        error_message: 'Insufficient credits. Resume explicitly after restoring credits.',
        result: { ...step.result, assistant_execution: { version: 1, state: 'exhausted', resultContractVersion: 2,
          orphan_plan_claim_id: claim.claim_id, manualResumeOnly: true, turns: previousTurns, messages } },
      }],
    }, 'credit checkpoint');
  } catch (saveError) {
    throw new AggregateError([error, saveError], 'Orphan credit checkpoint unconfirmed; reconciliation required');
  }
  return { executionStatus: 'exhausted' as const, creditExhausted: true, isDone: false as const,
    resumeFromStepId: step.id, turns: 0, text: '', messages: [], usage: {}, steps: [] };
}
