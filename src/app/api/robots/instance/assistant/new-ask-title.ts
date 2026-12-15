import { after } from 'next/server';
import { assistantUserDatabase } from '@/lib/security/assistant-instance-access';
import { instanceTitleTopic } from '@/lib/services/robot-instance/instance-title-topic';

export const NEW_ASK_NAME = 'Assistant Session';

/** Best effort for the first admitted human turn only. No transcript read, model,
 * service-role fallback or extra workflow step. Never retry an ambiguous write. */
export function scheduleNewAskTitle(request: Request, scope: {
  instanceId: string; siteId: string; userId: string; createdRevision: string;
}, message: string) {
  const title = instanceTitleTopic(message.slice(0, 2_000)) || `Chat · ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  try {
    after(async () => {
      try {
        const { error } = await assistantUserDatabase(request).from('remote_instances')
          .update({ name: title, updated_at: new Date().toISOString() })
          .eq('id', scope.instanceId).eq('site_id', scope.siteId).eq('user_id', scope.userId)
          .eq('is_archived', false).eq('name', NEW_ASK_NAME).eq('updated_at', scope.createdRevision)
          .abortSignal(AbortSignal.timeout(3_000));
        if (error) console.warn('[Ask title] Update unavailable');
      } catch { console.warn('[Ask title] Update unavailable'); }
    });
  } catch { console.warn('[Ask title] Post-response work unavailable'); }
}