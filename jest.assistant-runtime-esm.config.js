import base from './jest.config.js';

export default {
  ...base,
  testMatch: [
    '<rootDir>/src/app/api/cron/assistant-respawn/__tests__/**/*.test.ts',
    '<rootDir>/src/app/api/robots/instance/assistant/__tests__/workflow-build.test.ts',
    '<rootDir>/src/app/api/robots/instance/assistant/__tests__/conversation-recovery-tools.test.ts',
    '<rootDir>/src/app/api/robots/instance/assistant/__tests__/publish-node-binding.test.ts',
    '<rootDir>/src/app/api/robots/instance/assistant/__tests__/bound-node-recovery-integration.test.ts',
    '<rootDir>/src/app/api/robots/instance/assistant/__tests__/conversation-recovery-integration.test.ts',
    '<rootDir>/src/app/api/robots/instance/assistant/__tests__/recovery-turn-guard.test.ts',
    '<rootDir>/src/app/api/robots/instance/assistant/__tests__/recovery-failure-boundary.test.ts',
    '<rootDir>/src/lib/services/__tests__/campaign-prompt-cache.test.ts',
    '<rootDir>/src/lib/services/__tests__/campaign-prompt-writes.test.ts',
    '<rootDir>/src/lib/services/robot-instance/__tests__/assistant-recovery.test.ts',
    '<rootDir>/src/lib/services/robot-instance/__tests__/assistant-stale-recovery.test.ts',
    '<rootDir>/src/lib/services/workflow-robot/__tests__/run-plan-relations.test.ts',
    '<rootDir>/src/lib/services/workflow-robot/__tests__/trigger-sync.test.ts',
    '<rootDir>/src/lib/services/workflow-robot/__tests__/procurement-triggers.test.ts',
    '<rootDir>/src/lib/services/workflow-robot/__tests__/procurement-access.test.ts',
    '<rootDir>/src/lib/services/workflow-robot/__tests__/procurement-history-access.test.ts',
    '<rootDir>/src/lib/services/workflow-robot/__tests__/dispatch-idempotency.test.ts',
    '<rootDir>/src/lib/services/workflow-robot/__tests__/route-access.test.ts',
    '<rootDir>/src/app/api/workflows/*/{test,runs}/__tests__/route.test.ts',
    '<rootDir>/src/app/api/workflows/triggers/dispatch/__tests__/route.test.ts',
  ],
};