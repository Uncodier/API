import { runRequirementCycle } from '@/app/api/robots/instance/assistant/requirement-runtime';
import type { RequirementRun } from '@/lib/harness/requirement-types';
import { transferRequirementCheckpoint } from '@/lib/harness/requirement-scheduler';
import { getMaxConcurrentRequirementRuns } from './scheduler-config';

export type CheckpointOffer = { run: RequirementRun; version: number };
type Result = { reqId: string; sessionId: string; status: string; continuation?: CheckpointOffer };

export async function executeRequirementCycle(run: RequirementRun, version?: number): Promise<Result> {
  'use step';
  // RA-18: no production opt-in before the real-model quality and cost gate.
  const rehearsal = process.env.NODE_ENV === 'test' && process.env.REQUIREMENT_HANDOFF_REHEARSAL === '1';
  if (!rehearsal) {
    if (version !== undefined || /^agent-(next|work)-/.test(run.runId)) throw new Error('Continuation requires a compatible worker');
    return runRequirementCycle(run);
  }
  const capacity = getMaxConcurrentRequirementRuns();
  const owned = await transferRequirementCheckpoint(run, version === undefined ? 'start' : 'consume', version, capacity);
  if (!owned) return { reqId: run.requirementId, sessionId: run.sessionId, status: 'not_claimed' };
  let continuation: CheckpointOffer | undefined;
  const result = await runRequirementCycle(owned, async checkpoint => {
    if (!Number.isSafeInteger(checkpoint) || checkpoint <= (version ?? 0) || continuation) {
      throw new Error('Requirement checkpoint did not advance');
    }
    const next = await transferRequirementCheckpoint(owned, 'offer', checkpoint, capacity);
    if (next) continuation = { run: next, version: checkpoint };
  });
  return continuation ? { ...result, continuation } : result;
}

// The cron recovers the stored session. Workflow must not replay an entire multi-effect slice.
executeRequirementCycle.maxRetries = 0;