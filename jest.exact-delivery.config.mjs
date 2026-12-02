// Offline contracts: no environment files or Next configuration loading.
export default {
  testEnvironment: 'node',
  testMatch: [
    '<rootDir>/src/lib/messaging/__tests__/exact*.test.ts',
    '<rootDir>/src/lib/services/whatsapp/__tests__/routed-text*.test.ts',
    '<rootDir>/src/lib/services/zavu/__tests__/template-approval-event.test.ts',
    '<rootDir>/src/app/api/integrations/zavu/webhook/__tests__/route.test.ts',
    '<rootDir>/src/app/api/agents/whatsapp/sendRoutedText/__tests__/*.test.ts',
    '<rootDir>/src/app/api/agents/tools/publish/__tests__/test-voice-delivery.test.ts',
  ],
  moduleNameMapper: { '^@/(.*)$': '<rootDir>/src/$1' },
  transform: { '^.+\\.tsx?$': ['ts-jest', { useESM: false, tsconfig: 'tsconfig.json' }] },
};