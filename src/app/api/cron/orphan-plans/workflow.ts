import { sleep } from 'workflow';
import { inspectOrphanTurn } from './turn-recovery';
import { acquirePlanExecutionLockStep, releasePlanExecutionLockStep } from '@/app/api/robots/instance/assistant/plan-steps';
import { claimOrphan, prepareOrphan, orphanTurn, pauseOrphan, type PauseReason } from './steps';
import { isPlanUuid, type OrphanClaim, type OrphanTurnFeedback } from './scope';

async function runClaim(claim: OrphanClaim, token: string) {
  let failureReason: PauseReason = 'interrupted';
  let stop: { reason: PauseReason; outcome: string } | undefined;
  try {
    const { context, stepIds } = await prepareOrphan(claim, token);
    let remaining = 50;
    steps: for (const stepId of stepIds) {
      let readRetries = 0;
      let feedback: OrphanTurnFeedback | undefined;
      for (let turn = 1; turn <= 10; turn++) {
        const lastTurn = --remaining === 0 ? 'workflow' : turn === 10 ? 'step' : false;
        let status: Awaited<ReturnType<typeof orphanTurn>>;
        try {
          status = await orphanTurn(context, claim, token, stepId, lastTurn, feedback);
        } catch {
          // An SDK transport failure may hide a committed result. It carries no trusted prompt data.
          status = { failure:'turn_interrupted' };
        }
        feedback = undefined;
        if (status && typeof status === 'object') {
          failureReason = 'reconciliation_required';
          const saved = await inspectOrphanTurn(claim, token, stepId, stepId === stepIds[stepIds.length - 1]);
          if (saved === 'completed') break;
          if (saved === 'insufficient_credits') {
            stop = { reason:'insufficient_credits', outcome:'insufficient_credits' }; break steps;
          }
          if (saved !== 'read_safe') throw new Error('No confirmed continuation for this step');
          failureReason = 'interrupted';
          // Do not hold a per-plan lease asleep for a long provider backoff.
          const delay = Math.max((readRetries + 1) * 1000, (status.retryNotBefore ?? 0) - Date.now());
          if (status.stop || delay > 60_000 || readRetries >= 2 || lastTurn) {
            const reason = status.stop ?? 'interrupted';
            stop = { reason, outcome:reason }; break steps;
          }
          feedback = { retryCount:++readRetries, failure:status.failure };
          await sleep(delay);
          continue;
        }
        if (status === 'completed') break;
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
      if (remaining === 0 && stepId !== stepIds[stepIds.length - 1]) return 'exhausted'; // CAS-paused on completion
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
