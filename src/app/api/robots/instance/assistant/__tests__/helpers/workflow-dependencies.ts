import { loadRuntimeModule } from '@/lib/custom-automation/test-helpers/load-runtime-module';
import { privateAskInstruction } from '../../private-ask-instruction';
import * as workflowProgress from '../../workflow-progress';

export function workflowDependencies(steps: Record<string, unknown>) {
  return {
    './workflow-progress': workflowProgress,
    './workflow-context': loadRuntimeModule('src/app/api/robots/instance/assistant/workflow-context.ts', {
      './private-ask-instruction': { privateAskInstruction },
      './steps': steps,
    }),
  };
}