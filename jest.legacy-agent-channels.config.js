import base from './jest.commands.config.js';

// Offline route contracts; no Next config, developer environment or providers.
export default {
  ...base,
  testMatch: [
    '<rootDir>/src/lib/services/email/__tests__/default-mailbox-license.test.ts',
    '<rootDir>/src/app/api/integrations/agentmail/messages/send-message/__tests__/*.test.ts',
    '<rootDir>/src/app/api/integrations/agentmail/webhook/message-received/__tests__/*.test.ts',
    '<rootDir>/src/lib/integrations/agentmail/__tests__/site-webhook-secret.test.ts',
    '<rootDir>/src/app/api/integrations/whatsapp/webhook/__tests__/*.test.ts',
  ],
};
