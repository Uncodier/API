import { prepareAssistantContext as prepareContext } from './assistant-context';
import { getStepMetadata } from 'workflow';
import { assertAssistantRecoveryActive } from '@/lib/services/robot-instance/assistant-recovery';
export { bindDirectPromptAgentStep } from './direct-agent-step';

/** Durable transport wrapper; cron and interactive execution share the same core. */
export async function prepareAssistantContext(...args: Parameters<typeof prepareContext>) {
  'use step';
  const preparation = args[20];
  if (preparation && getStepMetadata().attempt > 1) {
    // A lost step reply or interrupted worker is retried by Workflow, not by
    // starting a parallel Ask. A stop/new generation must win before re-reading.
    const { scope } = preparation;
    if (scope.instanceId !== args[0] || scope.siteId !== args[2] || scope.userId !== args[3]) {
      throw new Error('Assistant preparation scope mismatch');
    }
    await assertAssistantRecoveryActive(scope);
    args[20] = { ...preparation, retry: true };
  }
  return prepareContext(...args);
}