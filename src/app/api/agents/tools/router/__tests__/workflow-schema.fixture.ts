import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { dehydrateStepReturnValue, hydrateStepReturnValue } from '@workflow/core/serialization';
import { publicInputSchema } from '@/lib/tools/public-input-schema';

async function verify() {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const run = 'offline-schema-regression';
  const envelope = (parameters: unknown) => ({ steps: [{ toolResults: [{ result: {
    tools: Array.from({ length: 9 }, (_, i) => ({ name: i === 8 ? 'url_to_markdown' : `tool_${i}`,
      parameters: i === 8 ? parameters : { type: 'object', properties: {} } })),
  } }] }] });
  const parser = z.object({ url: z.string().url() });
  // Reproduce the exact failure path from production with the installed runtime.
  await assert.rejects(dehydrateStepReturnValue(envelope(parser), run, undefined),
    /steps\[0\]\.toolResults\[0\]\.result\.tools\[8\]\.parameters/);
  for (const result of [envelope(publicInputSchema(parser)), ...input]) {
    const serialized = await dehydrateStepReturnValue(result, run, undefined);
    const restored = await hydrateStepReturnValue(serialized, run, undefined);
    assert.deepEqual(restored, result);
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });