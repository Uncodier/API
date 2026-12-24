'use step';

import { supabaseAdmin } from '@/lib/database/supabase-client';
import { assertRecoveryScope, type AssistantRecoveryScope } from '@/lib/services/robot-instance/assistant-recovery-schema';
import { interruptedPauseMessage, isInterruptedPauseReason, type InterruptedPauseReason } from './interrupted-pause-policy';

export async function pauseInterruptedAssistantStep(
  scope: AssistantRecoveryScope, reason: InterruptedPauseReason,
): Promise<'paused' | 'superseded' | 'unconfirmed'> {
  'use step';
  try {
    assertRecoveryScope(scope);
    if (!isInterruptedPauseReason(reason)) return 'unconfirmed';
    // Project only the observed revision. Never move (potentially private) tool
    // evidence through this step, its public notice, or its workflow return value.
    let query = supabaseAdmin.from('instance_logs')
      .select('revision:details->assistant_recovery->>revision')
      .eq('id', scope.userMessageLogId).eq('instance_id', scope.instanceId)
      .eq('site_id', scope.siteId).eq('user_id', scope.userId)
      .eq('log_type', 'user_action').eq('trusted_user_action', true);
    if (scope.turnId) query = query.eq('details->assistant_recovery->>turnId', scope.turnId);
    const { data: action, error } = await query.maybeSingle();
    if (error) return 'unconfirmed';
    if (!action) return 'superseded';
    if (!action.revision) return 'unconfirmed';
    const { data, error: pauseError } = await supabaseAdmin.rpc('pause_interrupted_assistant_turn', {
      p_action: scope.userMessageLogId, p_instance: scope.instanceId, p_site: scope.siteId, p_user: scope.userId,
      p_revision: action.revision, p_generation: scope.generation ?? 0, p_reason: reason, p_message: interruptedPauseMessage(reason),
    });
    return !pauseError && (data === 'paused' || data === 'superseded') ? data : 'unconfirmed';
  } catch {
    // A lost acknowledgement is not evidence of either a pause or a failure.
    return 'unconfirmed';
  }
}
pauseInterruptedAssistantStep.maxRetries = 0;