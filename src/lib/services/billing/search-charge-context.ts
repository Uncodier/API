import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { AssistantExecutionBoundaryError } from '../robot-instance/assistant-execution-boundary';
import { toolCallKey } from '../tool-invocation';

type SearchOwner = { siteId: string; userId: string; instanceId: string;
  actionId?: string; planId?: string; stepId?: string; requirementId?: string; sessionId?: string; generation?: number };
type BillingScope = { siteId: string; operation: string; query: string; used: boolean };
const scopes = new AsyncLocalStorage<BillingScope>();

export function withSearchCharge<T>(owner: SearchOwner, queryKey: string, run: () => Promise<T>, callId?: string): Promise<T> {
  if (!owner.siteId || !owner.instanceId || !owner.userId || !/^[a-f0-9]{64}$/.test(queryKey)) {
    throw new AssistantExecutionBoundaryError('execution_check_failed');
  }
  // A plan can outlive the Ask which started it. Reclaim/worker/generation
  // changes are not new instructions. Requirements alone own generation scope.
  const work = owner.requirementId && owner.sessionId && Number.isSafeInteger(owner.generation)
    ? ['requirement',owner.requirementId,owner.sessionId,owner.generation]
    : owner.planId && owner.stepId ? ['step',owner.planId,owner.stepId]
    : owner.actionId ? ['action',owner.actionId] : undefined;
  if (!work) throw new AssistantExecutionBoundaryError('execution_check_failed');
  const call = toolCallKey(callId);
  const operation = createHash('sha256').update(JSON.stringify([call ? 'web-search:call:v2' : 'web-search:v1',owner.siteId,
    owner.instanceId,owner.userId,work,call ?? queryKey])).digest('hex');
  return scopes.run({siteId:owner.siteId,operation,query:queryKey,used:false},run);
}

/** A consumed debit is never a second dispatch permit, even if code inside a
 * tool retries. The database enforces the same rule across processes. */
export function takeSearchCharge(site: string, query: unknown) {
  const scope = scopes.getStore();
  if (!scope) return;
  if (scope.siteId !== site || scope.used || scope.query !== query) {
    throw new AssistantExecutionBoundaryError('tool_billing_unconfirmed');
  }
  scope.used = true;
  return scope.operation;
}