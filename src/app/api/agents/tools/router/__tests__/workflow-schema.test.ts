import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { z } from 'zod';
import { toolsRouterTool } from '../assistantProtocol';
import { urlToMarkdownTool } from '../../urlToMarkdown/assistantProtocol';
import { urlToMarkdownCore } from '../../urlToMarkdown/core';
import { publicInputSchema } from '@/lib/tools/public-input-schema';

jest.mock('../../urlToMarkdown/core', () => ({ urlToMarkdownCore: jest.fn() }));

jest.mock('@/lib/services/embeddings-service', () => ({ EmbeddingsService: {} }));
jest.mock('../screen-access', () => ({
  ...jest.requireActual('../screen-access'),
  loadToolScreenAccess: async () => ({ isAdmin: false, blockedScreens: [] }),
}));

it('preserves JSON Schema custom keywords without misidentifying them as a validator', () => {
  const schema = { type: 'object', properties: { text: { type: 'string' } }, _def: { note: 'custom annotation' } };
  expect(publicInputSchema(schema)).toEqual(schema);
});

it('serializes mixed discovery results through the installed Workflow step boundary and keeps native validation', async () => {
  const execute = jest.fn(async () => ({ success: true }));
  const parser = z.object({ url: z.string().url() });
  const router = toolsRouterTool([
    { name: 'generate_audio', description: 'Generate speech from text', parameters: { type: 'object', properties: {} }, execute },
    { ...urlToMarkdownTool(), description: 'Read webpage text' },
  ]);
  const search = await router.execute({ action: 'search', query: 'text' });
  expect(search.tools.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining(['generate_audio', 'url_to_markdown']));
  const describe = await router.execute({ action: 'describe', name: 'url_to_markdown' });
  expect(describe.parameters).toMatchObject({ type: 'object', required: ['url'] });
  // No JSON stringify workaround may hide a returned parser or executable function.
  for (const result of [search, describe]) expect(() => structuredClone(result)).not.toThrow();
  expect(execute).not.toHaveBeenCalled();
  expect(urlToMarkdownCore).not.toHaveBeenCalled();
  execFileSync(process.execPath, ['--import', 'tsx', resolve('src/app/api/agents/tools/router/__tests__/workflow-schema.fixture.ts')], {
    input: JSON.stringify([search, describe, { steps: [{ toolResults: [{ result: search }] }] }]), timeout: 30000,
  });
  expect(parser.safeParse({ url: 'invalid' }).success).toBe(false);
  const invalid = await router.execute({ action: 'call', name: 'url_to_markdown', args: {} });
  expect(invalid.success).toBe(false);
  expect(execute).not.toHaveBeenCalled();
  expect(urlToMarkdownCore).not.toHaveBeenCalled();
});