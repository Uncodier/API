import { after } from 'next/server';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import type { AIProvider } from '@/lib/custom-automation/ai-agent-executor';
import type { ExecutionRoutingReference } from '@/lib/services/ai/customer-routing';
import { InstanceContextManager } from '@/lib/services/robot-instance/InstanceContextManager';
import { canReadProcurementWorkflowInstanceAsActor } from '@/lib/services/workflow-robot/procurement-access';
import { getRedisClient } from '@/lib/utils/redis-client';
import { validateAssistantInferenceAdmission, withAssistantRouting } from './execution-routing';

export type HistoryMaintenance = {
  instanceId: string; userId: string; cursorLogId: string | null;
  provider: AIProvider; model: string; routing: ExecutionRoutingReference;
};

/** Next owns the callback after the completion step returns. This is cache
 * maintenance only: no tool access, workflow starts, or action/plan writes. */
export function scheduleHistoryMaintenance(actionId: string, work: HistoryMaintenance) {
  try {
    after(async () => {
      try {
        const { instanceId, userId, routing, provider, model, cursorLogId } = work;
        const { siteId } = routing;
        // Coalesce concurrent finishes/redeliveries for the same prefix. Let the
        // key expire even on lost replies; only the DB's contiguous CAS commits.
        const key = `instance-summary:${siteId}:${instanceId}:${cursorLogId ?? 'first'}`;
        if (await getRedisClient().set(key, actionId, 'EX', 900, 'NX') !== 'OK') return;
        const { data, error } = await supabaseAdmin.from('remote_instances').select('id')
          .eq('site_id', siteId).eq('id', instanceId).eq('user_id', userId).eq('is_archived', false).maybeSingle();
        if (error || !data || !await canReadProcurementWorkflowInstanceAsActor(siteId, instanceId, userId)) return;
        if (!await validateAssistantInferenceAdmission(siteId, routing)) return;
        await withAssistantRouting(siteId, routing, () =>
          new InstanceContextManager(instanceId, siteId).compactHistoryBatch(provider, model, cursorLogId));
      } catch {
        console.warn('[InstanceContext] Background summary unavailable');
      }
    });
  } catch {
    console.warn('[InstanceContext] Post-response work unavailable');
  }
}