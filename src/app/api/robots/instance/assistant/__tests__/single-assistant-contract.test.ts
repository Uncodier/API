import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = 'src/app/api/robots/instance/assistant';
const operations = 'src/lib/canvas/assistant';
const read = (file: string) => readFileSync(file, 'utf8');

it('has no workflow exit, placeholder tool or post-workflow model dispatch', () => {
  const runtime = ['route', 'workflow', 'assistant-tools', 'response-stream', 'assistant-turn-core']
    .map(name => read(join(root, `${name}.ts`))).join('\n');
  expect(runtime.match(/canvas_requested|canvasRequested|requestCanvas|fulfillCanvas|canvasTool\(/g)).toBeNull();
  for (const name of ['canvas-tool.ts', 'finish-canvas-ask.ts']) expect(existsSync(join(root, name))).toBe(false);
});

it('keeps model dispatch outside every Canvas operation and screen adapter', () => {
  const calls = readdirSync(operations).filter(name => name.endsWith('.ts') &&
    /chat\.completions|createOpenRouterClient|runScreenTurn|runNativeCanvas|AIAgentExecutor|executeAssistantStep/.test(read(join(operations, name))));
  expect(calls).toEqual([]);
});

it('keeps user prose out of the speech execution and retry boundaries', () => {
  const native = read(join(operations,'native.ts'));
  const card = read(join(operations,'session.ts'));
  // Literal title and URL selection is separate from interpreting speech intent.
  const handlers = [native.slice(native.indexOf('function canTranscribe(')),
    card.slice(card.indexOf('async transcribe('),card.indexOf('hasMediaSample()')),
    read(join(operations,'speech-retry.ts'))];
  for (const handler of handlers) {
    expect(handler.length).toBeGreaterThan(100);
    expect(handler).not.toMatch(/\b(?:message|initialMessage|speechConsent|requestedSpeech|checkSpeechRequest)\b/);
  }
});