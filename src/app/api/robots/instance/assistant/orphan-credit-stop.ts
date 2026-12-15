import type { OrphanClaim } from '@/app/api/cron/orphan-plans/scope';
import { consumeAdmissionDenial } from '@/lib/services/robot-instance/assistant-inference-admission';
import { isInsufficientCreditsError } from '@/lib/services/billing/credit-exhaustion-message';
import type { AssistantContext } from './types';

/** Transport the stop decision as data across the durable step, not as a provider error string. */
export async function unconfirmedOrphanBilling(markBillingUnconfirmed?: () => Promise<void>) {
  try { await markBillingUnconfirmed?.(); } catch {
    // A failed or unacknowledged CAS is not a reason to retry inference, nor
    // permission to overwrite the current owner. Send the same explicit stop.
  }
  return { executionStatus: 'reconciliation_required' as const, isDone: false as const,
    turns: 0, text: '', messages: [], usage: {}, steps: [] };
}

/** Only the exact site-admission denial can produce a manual credit checkpoint. */
export async function saveDeniedOrphanTurn(error: unknown, context: AssistantContext, claim: OrphanClaim,
  step: any, messages: any[], previousTurns: number, save: (params: any, phase: string) => Promise<void>,
  markBillingUnconfirmed: () => Promise<void>) {
  if (!consumeAdmissionDenial(context, error)) {
    if (isInsufficientCreditsError(error) || (error as {name?: string})?.name === 'OpenRouterBillingError') return unconfirmedOrphanBilling(markBillingUnconfirmed);
    throw error;
  }
  if (!messages.length) throw new Error('Missing pre-admission continuation history', { cause: error });
  try {
    await save({ plan_id: claim.plan_id, instance_id: claim.instance_id, site_id: claim.site_id,
      steps: [{ id: step.id, status: 'in_progress', completed_at: null,
        error_message: 'Insufficient credits. Resume explicitly after restoring credits.',
        result: { ...step.result, assistant_execution: { version: 1, state: 'exhausted', resultContractVersion: 2,
          orphan_plan_claim_id: claim.claim_id, manualResumeOnly: true, turns: previousTurns, messages } },
      }],
    }, 'credit checkpoint');
  } catch {
    return unconfirmedOrphanBilling();
  }
  return { executionStatus: 'exhausted' as const, creditExhausted: true, isDone: false as const,
    resumeFromStepId: step.id, turns: 0, text: '', messages: [], usage: {}, steps: [] };
}
