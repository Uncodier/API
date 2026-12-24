import base from './jest.harness.config.js';

// Offline active-runtime compatibility tests. No Next config or developer .env.
export default {
  ...base,
  testMatch: [
    '<rootDir>/src/app/api/agents/tools/leads_bulk_operations/__tests__/**/*.test.ts',
    '<rootDir>/src/app/api/robots/instance/assistant/__tests__/**/*.test.ts',
    '<rootDir>/src/lib/canvas/assistant/__tests__/ordinary-ask-flow.test.ts',
    '<rootDir>/src/app/api/agents/tools/router/__tests__/canvas-routing.test.ts',
    '<rootDir>/src/lib/custom-automation/__tests__/ai-agent-executor-boundary-forwarding.test.ts',
    '<rootDir>/src/lib/custom-automation/__tests__/ai-agent-executor-plan-context.test.ts',
    '<rootDir>/src/lib/services/robot-instance/__tests__/assistant-recovery-schema.test.ts',
    '<rootDir>/src/lib/services/robot-instance/__tests__/assistant-respawn.test.ts',
    '<rootDir>/src/lib/services/robot-instance/__tests__/plan-turn-progress.test.ts',
    '<rootDir>/src/lib/services/robot-instance/__tests__/pending-work.test.ts',
    '<rootDir>/src/lib/services/robot-instance/__tests__/send-now-route.test.ts',
    '<rootDir>/src/lib/services/workflow-robot/__tests__/plan-result.test.ts',
    '<rootDir>/src/lib/services/workflow-robot/__tests__/result-contract.test.ts',
    '<rootDir>/src/lib/services/workflow-robot/__tests__/result-materialization.test.ts',
    '<rootDir>/src/lib/services/workflow-robot/__tests__/result-shape.test.ts',
    '<rootDir>/src/lib/services/workflow-robot/__tests__/run-plan.test.ts',
    '<rootDir>/src/lib/services/workflow-robot/__tests__/turn-checkpoint.test.ts',
    '<rootDir>/src/lib/services/workflow-robot/__tests__/step-prompt-contract.test.ts',
  ],
  // ESM/import.meta suites run separately rather than transpiling their mocks.
  // ui-media-contract.test.ts is already covered by the full test:ai suite.
  testPathIgnorePatterns: [
    ...base.testPathIgnorePatterns,
    '/workflow-build.test.ts$',
    '/bound-node-recovery-integration.test.ts$',
    '/conversation-recovery-integration.test.ts$',
    '/recovery-turn-guard.test.ts$',
    '/recovery-failure-boundary.test.ts$',
    '/ui-media-contract.test.ts$',
    '/conversation-recovery-tools.test.ts$',
    '/publish-node-binding.test.ts$',
  ],
};