import { executeRequirementCycle } from './agent-step';
import type { RequirementRun } from '@/lib/harness/requirement-types';

/** Only the authenticated worker can return a continuation. Never infer one from status. */
export async function runCronAppsWorkflow(run: RequirementRun) {
  'use workflow';
  let result = await executeRequirementCycle(run);
  while (result.continuation) {
    const { run: next, version } = result.continuation;
    if (result.status !== 'running' || next.requirementId !== run.requirementId || next.siteId !== run.siteId ||
        next.userId !== run.userId || next.instanceId !== run.instanceId || next.sessionId !== run.sessionId ||
        next.executionGeneration !== run.executionGeneration || !Number.isSafeInteger(version) || version < 1) {
      throw new Error('Invalid requirement checkpoint transfer');
    }
    result = await executeRequirementCycle(next, version);
  }
  return result;
}