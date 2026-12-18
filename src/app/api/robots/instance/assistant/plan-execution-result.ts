import type { AssistantPlanOwnership } from './plan-ownership';

export type PlanExecutionLockResult =
  | { state: 'acquired'; token: string }
  | { state: 'contended' }
  | { state: 'unavailable' };

export type PlanStepExecutionResult = {
  text: string;
  messages: any[];
  output?: any;
  usage: Record<string, any>;
  steps: any[];
  turns: number;
} & (
  | { executionStatus: 'checkpointed' | 'reconciliation_required' | 'context_overflow'; isDone: false }
  | { executionStatus: 'cancellation_denied' | 'cancellation_paused' | 'cancellation_unconfirmed'; isDone: false }
  | { executionStatus: 'completed'; isDone: true }
  | { executionStatus: 'cancelled'; isDone: false }
  | { executionStatus: 'insufficient_credits'; isDone: false; resumeFromStepId: string }
  | { executionStatus: 'needs_input' | 'failed' | 'progress_report'; isDone: false; resumeFromStepId: string }
  | { executionStatus: 'deferred'; isDone: false; ownership: Exclude<AssistantPlanOwnership, { state: 'standalone' }> }
);
