import base from './jest.harness.config.js';
// Offline only. Do not load Next config, real credentials, or a hosted project.
export default {...base,setupFiles:[],testMatch:['<rootDir>/src/lib/canvas/media/__tests__/**/*.test.ts','<rootDir>/src/lib/canvas/assistant/__tests__/media-*.test.ts','<rootDir>/src/lib/services/video-analysis/__tests__/canvas-local-decoder.test.ts']};
