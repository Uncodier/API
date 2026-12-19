import { sleep } from 'workflow';
import { inspectOrphanCancellation, inspectOrphanTurn } from './turn-recovery';
import { acquirePlanExecutionLockStep, releasePlanExecutionLockStep } from '@/app/api/robots/instance/assistant/plan-steps';
import { claimOrphan, prepareOrphan, orphanTurn, pauseOrphan, deferOrphanRead, type PauseReason } from './steps';
import { isPlanUuid, type OrphanClaim, type OrphanTurnFeedback } from './scope';

function confirmsWorkerFailure(status: Exclude<Awaited<ReturnType<typeof orphanTurn>>, string>) {
  return ['turn_interrupted', 'execution_boundary', 'provider_unavailable', 'checkpoint_unavailable'].includes(status.failure) &&
    (status.stop === undefined || status.stop === 'interrupted' || status.stop === 'reconciliation_required') &&
    (status.retryNotBefore === undefined || Number.isFinite(status.retryNotBefore));
}

/** A lost delivery may conceal a dispatched cancellation, even when the old
 * read checkpoint is still visible. Only observe; a claim-only pause could
 * overwrite another writer's later revision or race the still-running worker. */
async function observeLostDelivery(claim: OrphanClaim, token: string, stepId: string, lastStep: boolean) {
  for (let observation = 0; observation < 2; observation++) {
    try {
      if (observation) await sleep(1000);
      const saved = await inspectOrphanTurn(claim, token, stepId, lastStep, true);
      if (saved === 'completed' || saved === 'cancelled') return saved;
    } catch { /* A late commit may retire the claim between two reads. */ }
  }
  return 'reconciliation_required';
}

async function runClaim(claim: OrphanClaim, token: string) {
  let failureReason: PauseReason = 'interrupted';
  let stop: { reason: PauseReason; outcome: string } | undefined;
  try {
    const { context, stepIds } = await prepareOrphan(claim, token);
    steps: for (const stepId of stepIds) {
      let consecutiveReadRetries = 0;
      let feedback: OrphanTurnFeedback | undefined;
      while (true) {
        let status: Awaited<ReturnType<typeof orphanTurn>>;
        try {
          status = await orphanTurn(context, claim, token, stepId, undefined, feedback);
        } catch {
          const saved = await observeLostDelivery(claim, token, stepId, stepId === stepIds[stepIds.length - 1]);
          if (saved === 'completed') break;
          return saved;
        }
        if (status === 'cancellation_unconfirmed') {
          // Never send this through generic turn recovery or its pause finalizer.
          try { return await inspectOrphanCancellation(claim, stepId); }
          catch { return 'reconciliation_required'; }
        }
        feedback = undefined;
        if (status && typeof status === 'object') {
          if (!confirmsWorkerFailure(status)) return 'reconciliation_required';
          failureReason = 'reconciliation_required';
          const lastStep = stepId === stepIds[stepIds.length - 1];
          let saved = await inspectOrphanTurn(claim, token, stepId, lastStep);
          if (saved === 'cancelled') return saved;
          if (saved === 'wait_for_completion') {
            // Never turn a running gate, elapsed time, or a reset into a retry.
            await sleep(1000);
            saved = await inspectOrphanTurn(claim, token, stepId, lastStep);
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
          const delay = Math.max((consecutiveReadRetries + 1) * 1000, (status.retryNotBefore ?? 0) - Date.now());
          if (status.stop || delay > 60_000 || consecutiveReadRetries >= 2) {
            if (!status.stop && status.failure !== 'turn_interrupted' && delay <= 86_400_000) {
              // Only a classified, settled read may hand off. Never pause over
              // an unknown handoff or replay the last invocation.
              try {
                if (await deferOrphanRead(claim, stepId, delay)) return 'deferred';
              } catch { return 'reconciliation_required'; }
            }
            const reason = status.stop ?? 'interrupted';
            stop = { reason, outcome:reason }; break steps;
          }
          feedback = { retryCount:++consecutiveReadRetries, failure:status.failure };
          await sleep(delay);
          continue;
        }
        if (status === 'completed') break;
        if (status === 'checkpointed') {
          // A committed turn ends the incident. The next durable dispatch reads
          // the acknowledged history and rechecks the live claim, lock and revision.
          consecutiveReadRetries = 0;
          continue;
        }
        if (status === 'insufficient_credits' || status === 'deferred' || status === 'reconciliation_required') {
          stop = { reason: status === 'deferred' ? 'interrupted' : status, outcome: status }; break steps;
        }
        // These outcomes were already persisted by the worker. In particular,
        // cancellation must not start another step or issue a follow-up pause.
        if (status === 'cancelled' || status === 'cancellation_denied' || status === 'cancellation_paused' ||
            status === 'failed' || status === 'needs_input' || status === 'progress_report' || status === 'context_overflow') return status;
        // An unknown/missing payload does not confirm a worker failure either.
        return 'reconciliation_required';
      }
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
