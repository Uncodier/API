import { sleep } from 'workflow';
import { inspectOrphanCancellation, inspectOrphanTurn } from './turn-recovery';
import { acquirePlanExecutionLockStep, releasePlanExecutionLockStep } from '@/app/api/robots/instance/assistant/plan-steps';
import { PLAN_WORK_TURNS } from '@/app/api/robots/instance/assistant/plan-turn-budget';
import { claimOrphan, prepareOrphan, orphanTurn, pauseOrphan, type PauseReason } from './steps';
import { isPlanUuid, type OrphanClaim, type OrphanTurnFeedback } from './scope';

async function runClaim(claim: OrphanClaim, token: string) {
  let failureReason: PauseReason = 'interrupted';
  let stop: { reason: PauseReason; outcome: string } | undefined;
  try {
    const { context, stepIds } = await prepareOrphan(claim, token);
    let remainingWorkTurns = 5 * PLAN_WORK_TURNS;
    steps: for (const stepId of stepIds) {
      let readRetries = 0;
      let feedback: OrphanTurnFeedback | undefined;
      let lastTurn: false | 'step' | 'workflow' = false;
      for (let turn = 1; turn <= PLAN_WORK_TURNS + 1; turn++) {
        // Check before dispatch: even a fresh step can have zero work turns left.
        lastTurn = remainingWorkTurns === 0 ? 'workflow' : turn > PLAN_WORK_TURNS ? 'step' : false;
        if (!lastTurn) remainingWorkTurns--;
        let status: Awaited<ReturnType<typeof orphanTurn>>;
        let lostReply = false;
        try {
          status = await orphanTurn(context, claim, token, stepId, lastTurn, feedback);
        } catch {
          // Unlike a failure returned by the worker, this does not tell us it
          // stopped. Its model call, billing or checkpoint CAS may still be live.
          lostReply = true;
          status = { failure:'turn_interrupted' };
        }
        feedback = undefined;
        if (status && typeof status === 'object') {
          failureReason = 'reconciliation_required';
          const lastStep = stepId === stepIds[stepIds.length - 1];
          let saved = await inspectOrphanTurn(claim, token, stepId, lastStep, lostReply);
          if (saved === 'cancelled') return saved;
          if (saved === 'wait_for_completion' || (lostReply && saved === 'read_safe')) {
            // A lost worker reply can race its completion CAS. Observe once;
            // never turn a running gate, elapsed time, or a reset into a retry.
            await sleep(1000);
            saved = await inspectOrphanTurn(claim, token, stepId, lastStep, lostReply);
            if (saved === 'cancelled') return saved;
            if (saved !== 'completed' && saved !== 'insufficient_credits') {
              stop = { reason:'reconciliation_required', outcome:'reconciliation_required' }; break steps;
            }
          }
          if (saved === 'completed') { failureReason = 'interrupted'; break; }
          if (saved === 'insufficient_credits') {
            stop = { reason:'insufficient_credits', outcome:'insufficient_credits' }; break steps;
          }
          if (saved !== 'read_safe') throw new Error('No confirmed continuation for this step');
          failureReason = 'interrupted';
          // Do not hold a per-plan lease asleep for a long provider backoff.
          const delay = Math.max((readRetries + 1) * 1000, (status.retryNotBefore ?? 0) - Date.now());
          // A read retry is work, not a reason to invoke the closing report.
          if (status.stop || delay > 60_000 || readRetries >= 2 || turn >= PLAN_WORK_TURNS || remainingWorkTurns === 0) {
            const reason = status.stop ?? 'interrupted';
            stop = { reason, outcome:reason }; break steps;
          }
          feedback = { retryCount:++readRetries, failure:status.failure };
          await sleep(delay);
          continue;
        }
        if (status === 'cancellation_unconfirmed') {
          try { return await inspectOrphanCancellation(claim,stepId); } catch { return 'reconciliation_required'; }
        }
        if (status === 'cancelled' || status === 'cancellation_denied' || status === 'cancellation_paused') return status;
        if (status === 'completed') break;
        // The worker already paused by CAS and saved the reply in step.actual_output.
        if (status === 'progress_report') return status;
        if (status === 'checkpointed' && !lastTurn) continue;
        if (status === 'insufficient_credits' || status === 'deferred' || status === 'checkpointed') {
          stop = { reason: status === 'insufficient_credits' ? status : 'interrupted',
            outcome: status === 'checkpointed' ? 'exhausted' : status };
          break steps;
        }
        if (status === 'reconciliation_required') {
          stop = { reason: status, outcome: status }; break steps;
        }
        // failed / exhausted / needs_input were terminally CAS-saved by the turn.
        if (status === 'failed' || status === 'exhausted' || status === 'needs_input') return status;
        throw new Error('Unrecognized orphan turn outcome');
      }
      // A workflow-final completion CAS also pauses any remaining steps. Never
      // issue a second workflow report, even when this one completed its step.
      if (lastTurn === 'workflow' && stepId !== stepIds[stepIds.length - 1]) return 'exhausted';
    }
  } catch (original) {
    try {
      await pauseOrphan(claim, failureReason);
    } catch {
      console.error('Scoped orphan stop unconfirmed after worker failure');
    }
    throw original;
  }
  if (stop) return await pauseOrphan(claim, stop.reason) ? stop.outcome : 'claim_inactive';
  return 'completed';
}

export async function runOrphanPlan(planId: string) {
  'use workflow';
  if (!isPlanUuid(planId)) throw new Error('Invalid orphan plan target');
  const lock = await acquirePlanExecutionLockStep(planId);
  if (lock.state !== 'acquired') return lock.state;
  try {
    const claim = await claimOrphan(planId);
    return claim ? await runClaim(claim, lock.token) : 'not_claimed';
  } finally {
    // Lock release is token-scoped, best effort, and has a TTL. It must never
    // replace the original execution error or an acknowledged terminal result.
    try { await releasePlanExecutionLockStep(planId, lock.token); }
    catch { console.error('Orphan plan lock release unconfirmed'); }
  }
}
