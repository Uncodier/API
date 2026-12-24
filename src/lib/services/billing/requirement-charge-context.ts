import { AsyncLocalStorage } from 'node:async_hooks';
import { AssistantExecutionBoundaryError } from '../robot-instance/assistant-execution-boundary';

type ChargeContext = { siteId: string; requirementId: string; sessionId: string; runId?: string; executionGeneration?: number;
  operationId?: string; onBillingStop?: (error: AssistantExecutionBoundaryError) => void };
const contexts = new AsyncLocalStorage<ChargeContext>();

/** Host-only attribution, not permission or a new charge. Never read model args. */
export function withRequirementChargeContext<T>(context: ChargeContext, operation: () => T): T {
  return contexts.run({ ...context }, operation);
}

export function requirementChargeMetadata(siteId: string): Record<string, string> {
  const context = contexts.getStore();
  if (!context) return {};
  if (context.siteId !== siteId) throw new Error('Requirement charge tenant mismatch');
  return { requirement_id: context.requirementId, session_id: context.sessionId,
    ...(context.operationId ? { requirement_operation_id: context.operationId } : {}) };
}

/** Only a trusted server dispatch has a run and generation. No fallthrough to
 * an unguarded debit when its scope is malformed or its RPC is unavailable. */
export function requirementToolAdmission(siteId: string) {
  const context = contexts.getStore();
  if (!context || (context.runId === undefined && context.executionGeneration === undefined)) return;
  if (context.siteId !== siteId || !context.runId || !Number.isSafeInteger(context.executionGeneration)) {
    throw new AssistantExecutionBoundaryError('execution_check_failed');
  }
  return {
    scope: { p_requirement_id: context.requirementId, p_session_id: context.sessionId,
      p_run_id: context.runId, p_generation: context.executionGeneration },
    stop(insufficient: boolean): never {
      const error = new AssistantExecutionBoundaryError(insufficient ? 'operation_budget_insufficient' : 'tool_billing_unconfirmed');
      context.onBillingStop?.(error);
      throw error;
    },
  };
}