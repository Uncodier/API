/**
 * Cycle envelopes per requirement/item. Reads the declarative budget from
 * the Flow Registry and throws typed errors when the caller is over budget, so
 * the self-heal module (see `requirement-self-heal.ts`) can turn an exhausted
 * envelope into a deterministic next action (rotate → downgrade → assume → needs_review).
 *
 * Rationale: keeping budgets declarative (in the registry) and enforcement
 * deterministic (here) prevents ad-hoc "just one more retry" decisions
 * leaking into the orchestrator.
 */

import type { RequirementKind } from './requirement-flows';
import { getFlow } from './requirement-flows';

export type BudgetScope = 'item' | 'requirement';

export class BudgetExhaustedError extends Error {
  constructor(
    public readonly scope: BudgetScope,
    public readonly limit: number,
    public readonly used: number,
  ) {
    super(`budget exhausted for scope=${scope}: used ${used}/${limit}`);
    this.name = 'BudgetExhaustedError';
  }
}

export interface BudgetUsage {
  cycles_used_item: number;
  /** Historical telemetry; never used to stop a plan. */
  turns_used_step?: number;
  cycles_used_requirement: number;
}

/** Pure budget validation for callers with durable usage counters. */
export function assertBudget(kind: RequirementKind, usage: BudgetUsage): void {
  const flow = getFlow(kind);
  const env = flow.cost_envelope;
  if (usage.cycles_used_item >= env.max_cycles_per_item) {
    throw new BudgetExhaustedError('item', env.max_cycles_per_item, usage.cycles_used_item);
  }
  if (usage.cycles_used_requirement >= env.max_cycles_per_requirement) {
    throw new BudgetExhaustedError(
      'requirement',
      env.max_cycles_per_requirement,
      usage.cycles_used_requirement,
    );
  }
}

export function budgetRemaining(kind: RequirementKind, usage: BudgetUsage): {
  item: number;
  requirement: number;
} {
  const env = getFlow(kind).cost_envelope;
  return {
    item: Math.max(0, env.max_cycles_per_item - usage.cycles_used_item),
    requirement: Math.max(0, env.max_cycles_per_requirement - usage.cycles_used_requirement),
  };
}

/** Scheduler's coarse cycle circuit, independent of plan turn counts. */
export function getRequirementCycleBudget(
  kind: RequirementKind,
  itemCount: number,
  perItemOverride?: string,
): { perItem: number; requirement: number } {
  const envelope = getFlow(kind).cost_envelope;
  const configured = Number(perItemOverride);
  const perItem = Number.isSafeInteger(configured) && configured > 0
    ? configured
    : envelope.max_cycles_per_item;
  const count = Number.isSafeInteger(itemCount) && itemCount > 0 ? itemCount : 1;
  return {
    perItem,
    requirement: Math.min(envelope.max_cycles_per_requirement, perItem * count),
  };
}
