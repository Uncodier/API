import { z } from 'zod';
import type { RequirementCommandSource } from '@/lib/services/requirement-command';

export class HrError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) {
    super(message);
    this.name = 'HrError';
  }
}

const id = z.string().uuid();
const source = z.object({ siteId: id, userId: id, instanceId: id, actionId: id }).strict();

/** Only the host supplies scope. Never discover a user/action from the model's
 * arguments or from the most recent chat log. No write retries on lost replies. */
export async function dispatchHr(scope: RequirementCommandSource, operation: string, items: Record<string, unknown>[] | null, apply = false): Promise<unknown> {
  const bound = source.safeParse(scope);
  if (!bound.success) throw new HrError('forbidden', 403, 'An authenticated HR conversation is required.');
  let result;
  try {
    const { supabaseAdmin } = await import('@/lib/database/supabase-client');
    const rpc = operation === 'contracts.onboard' ? 'hr_mcp_onboard' : 'hr_mcp_dispatch';
    result = await supabaseAdmin.rpc(rpc, {
      p_site: bound.data.siteId, p_actor: bound.data.userId,
      p_instance: bound.data.instanceId, p_action: bound.data.actionId,
      p_operation: operation, p_items: items, p_apply: apply,
    }).abortSignal(AbortSignal.timeout(30_000));
  } catch {
    throw new HrError('outcome_unknown', 503, 'HR response unavailable. Check current state before retrying.');
  }
  if (result.error) {
    switch (result.error.code) {
      case '42501': throw new HrError('forbidden', 403, 'HR access or confirmation denied.');
      case '22023': throw new HrError('invalid_operation', 400, 'HR operation rejected. Check inputs, eligibility and current state.');
      case '40001': throw new HrError('conflict', 409, 'HR state changed. Recheck the batch before continuing.');
      case 'PGRST202': case '55000': case '42883': case '42P01':
        throw new HrError('migration_required', 503, 'Required HR module or assistant bridge is unavailable.');
      default: throw new HrError('outcome_unknown', 503, 'HR response unavailable. Check current state before retrying.');
    }
  }
  return result.data;
}