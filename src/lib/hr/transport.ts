import { z } from 'zod';
import type { RequirementCommandSource } from '@/lib/services/requirement-command';
import { ScreenError } from '@/lib/tools/resource-errors';

export class HrError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) {
    super(message);
    this.name = 'HrError';
  }
}

const id = z.string().uuid();
const source = z.object({ siteId: id, userId: id, instanceId: id, actionId: id }).strict();

export type HrDispatch = (scope: RequirementCommandSource, operation: string,
  items: Record<string, unknown>[] | null, apply: boolean) => Promise<unknown>;

/** The live host retains the proof. PostgREST authenticates the actor independently. */
export function bindHrDispatch(host: RequirementCommandSource, proof: string,
  delegate: () => Promise<(name: string, args: Record<string, unknown>) => Promise<unknown>>,
  ensureLive: () => Promise<void>): HrDispatch {
  return async (scope, operation, items, apply) => {
    const bound = source.safeParse(scope);
    if (!bound.success || !/^[a-f0-9]{64}$/.test(proof) || bound.data.siteId !== host.siteId ||
        bound.data.userId !== host.userId || bound.data.instanceId !== host.instanceId || bound.data.actionId !== host.actionId) {
      throw new HrError('forbidden', 403, 'An authenticated HR conversation is required.');
    }
    const rpc = await delegate();
    try {
      const result = await rpc(operation === 'contracts.onboard' ? 'hr_mcp_onboard' : 'hr_mcp_dispatch', {
        p_site: host.siteId, p_proof: proof, p_instance: host.instanceId, p_action: host.actionId,
        p_operation: operation, p_items: items, p_apply: apply,
      });
      await ensureLive();
      return result;
    } catch (error) {
      if (error instanceof ScreenError && error.code === 'forbidden') throw new HrError('forbidden', 403, 'HR access or confirmation denied.');
      if (error instanceof ScreenError && error.code === 'invalid_input') throw new HrError('invalid_operation', 400, 'HR operation rejected. Check inputs and current state.');
      throw new HrError('outcome_unknown', 503, 'HR response unavailable. Check current state before retrying.');
    }
  };
}