import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { GEAR_INDEPENDENT_TURN_INSTRUCTION } from '../gear-turn-instruction';

it('anchors Gear to its preserved request and treats sibling tasks as context, not replay authority', () => {
  expect(GEAR_INDEPENDENT_TURN_INSTRUCTION).toContain('preserved conversation owns that same original request');
  expect(GEAR_INDEPENDENT_TURN_INSTRUCTION).toContain('not a queue of tasks assigned to you');
  expect(GEAR_INDEPENDENT_TURN_INSTRUCTION).toContain("Never repeat a sibling's pending mutation");
  expect(GEAR_INDEPENDENT_TURN_INSTRUCTION).toContain('read-only tools');
  expect(GEAR_INDEPENDENT_TURN_INSTRUCTION).toContain('tool-side permissions remain required');
  const source = readFileSync(resolve(process.cwd(), 'src/app/api/robots/instance/assistant/assistant-context.ts'), 'utf8');
  expect(source).toContain("agentType === 'gear' && directExecution ? GEAR_INDEPENDENT_TURN_INSTRUCTION : ''");
});