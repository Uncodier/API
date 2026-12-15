'use step';

import {
  initializeAssistantRecovery, loadAssistantRecovery, assertAssistantRecoveryActive,
  markAssistantRecoveryInFlight, checkpointAssistantRecovery, recoverSettledAssistantTurn,
  RecoveryError,
  type AssistantRecoveryScope, type AssistantRecoveryExecution,
} from '@/lib/services/robot-instance/assistant-recovery';
import { withAssistantRouting } from './execution-routing';

export async function prepareRecoveryStep(
  scope: AssistantRecoveryScope, execution: AssistantRecoveryExecution, resumeToken?: string,
) {
  'use step';
  try {
    if (resumeToken) {
      const snapshot = await loadAssistantRecovery(scope, resumeToken);
      return await withAssistantRouting(scope.siteId, snapshot.execution.executionRouting,
        async () => ({ ok: true as const, snapshot }));
    }
    await withAssistantRouting(scope.siteId, execution.executionRouting,
      () => initializeAssistantRecovery(scope, execution));
    return { ok: true as const, snapshot: undefined };
  } catch {
    return { ok: false as const };
  }
}

export async function guardRecoveryStep(scope: AssistantRecoveryScope): Promise<boolean> {
  'use step';
  try {
    await assertAssistantRecoveryActive(scope);
    return true;
  } catch { return false; }
}

type CheckpointOutcome = 'saved' | 'paused' | 'superseded' | 'unconfirmed';

function writeOutcome(error: unknown): 'superseded' | 'unconfirmed' {
  return error instanceof RecoveryError && ['inactive', 'superseded', 'conflict'].includes(error.code)
    ? 'superseded' : 'unconfirmed';
}

export async function beginRecoveryStep(scope: AssistantRecoveryScope, messages?: unknown[], kind: 'turn' | 'plan' = 'turn'): Promise<CheckpointOutcome> {
  'use step';
  try { return await markAssistantRecoveryInFlight(scope, messages, kind); }
  catch (error) { return writeOutcome(error); }
}

export async function checkpointRecoveryStep(
  scope: AssistantRecoveryScope, messages: unknown[], continuation?: { responseNodeIds: string[] },
): Promise<CheckpointOutcome> {
  'use step';
  try {
    return await checkpointAssistantRecovery(scope, { messages, continuation });
  } catch (error) { return writeOutcome(error); }
}

export async function recoverSettledTurnStep(scope: AssistantRecoveryScope, retryNotBefore?: number, forceEvidenceOnly = false) {
  'use step';
  return recoverSettledAssistantTurn(scope, retryNotBefore, forceEvidenceOnly);
}

// Retrying these read-modify-write steps could consume another generation's claim.
prepareRecoveryStep.maxRetries = 0;
guardRecoveryStep.maxRetries = 0;
beginRecoveryStep.maxRetries = 0;
checkpointRecoveryStep.maxRetries = 0;
recoverSettledTurnStep.maxRetries = 0;