import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { describe, expect, it, jest } from '@jest/globals';
jest.mock('@/lib/services/embeddings-service', () => ({ EmbeddingsService: {} }));
jest.mock('../screen-access', () => ({
  ...jest.requireActual<typeof import('../screen-access')>('../screen-access'),
  loadToolScreenAccess: async () => ({ isAdmin: false, blockedScreens: [] }),
}));
import {
  hoistRoutedToolResult,
  isAlwaysOnToolName,
  toolsRouterTool,
} from '../assistantProtocol';

describe('native schema discovery', () => {
  it('can checkpoint mixed audio search results and describe a Zod tool without exporting its parser', async () => {
    const execute = jest.fn(async () => ({ success: true }));
    const router = toolsRouterTool([
      { name: 'generate_audio', description: 'Generate audio from text', parameters: { type: 'object', properties: {} }, execute },
      { name: 'url_to_markdown', description: 'Extract text', parameters: z.object({ url: z.string().url() }), execute },
    ]);
    const search = structuredClone(await router.execute({ action: 'search', query: 'generate_audio text to speech' }));
    const described = structuredClone(await router.execute({ action: 'describe', name: 'url_to_markdown' }));
    expect(search.tools.map((tool: {name: string}) => tool.name)).toEqual(['generate_audio']);
    expect(search.tools[0].parameters).toEqual({ type: 'object', properties: {} });
    expect(search.hint).toContain('without another search or describe');
    expect(described.parameters).toMatchObject({ type: 'object', properties: { url: { type: 'string', format: 'uri' } }, required: ['url'] });
    const broad = structuredClone(await router.execute({ action: 'search', query: 'text' }));
    expect(broad.tools.find((tool: {name: string}) => tool.name === 'url_to_markdown').parameters).toEqual(described.parameters);
    expect(execute).not.toHaveBeenCalled();
    expect(await router.execute({ action: 'call', name: 'generate_audio', args: {} })).toMatchObject({ success: true });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('does not publish a fabricated zero-argument schema for an incomplete registration', async () => {
    const execute = jest.fn();
    const tool = { name: 'generate_audio', description: 'Test', execute };
    // @ts-expect-error Exercise a malformed runtime registration with no declared parameters.
    const router = toolsRouterTool([tool]);
    const result = await router.execute({ action: 'search', query: tool.name });
    expect(result.tools.map((entry: {name: string}) => entry.name)).toEqual([tool.name]);
    expect(result.tools[0]).not.toHaveProperty('parameters');
    const description = await router.execute({ action: 'describe', name: tool.name });
    expect(description.success).toBe(false);
    expect(description).not.toHaveProperty('parameters');
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('tools router webSearch forwarding', () => {
  it('treats webSearch as first-class / always-on', () => {
    expect(isAlwaysOnToolName('webSearch')).toBe(true);
  });

  it('hoists results[{title,url,snippet}] so the caller does not only see the answer', () => {
    const hoisted = hoistRoutedToolResult({
      success: true,
      result: 'CANACAR focuses on freight associations.',
      results: [
        { title: 'CANACAR', url: 'https://canacar.mx', snippet: 'Cámara Nacional' },
      ],
      answer: 'CANACAR focuses on freight associations.',
    });
    expect(hoisted.results).toEqual([
      { title: 'CANACAR', url: 'https://canacar.mx', snippet: 'Cámara Nacional' },
    ]);
    expect(hoisted.answer).toContain('CANACAR');
  });

  it('forwards hoisted results on tools action=call', async () => {
    const router = toolsRouterTool([
      {
        name: 'webSearch',
        description: 'search',
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
        execute: async () => ({
          result: 'Answer without urls',
          answer: 'Answer without urls',
          results: [{ title: 'AMPI', url: 'https://ampi.org.mx', snippet: 'inmobiliario' }],
        }),
      },
    ]);
    const out = await router.execute({
      action: 'call',
      name: 'webSearch',
      args: '{"query":"AMPI Mexico"}',
    });
    expect(out.success).toBe(true);
    expect(out).toHaveProperty('results.0.url', 'https://ampi.org.mx');
  });

  it('preserves search citation metadata and sources through routing', () => {
    const citations = [{ type: 'url_citation', url: 'https://example.invalid/source', title: 'Source' }];
    const sources = [{ type: 'url', url: 'https://example.invalid/source' }];
    expect(hoistRoutedToolResult({ result: { results: [], answer: 'Grounded answer', citations, sources } }))
      .toMatchObject({ citations, sources });
  });
});

describe('routed failure certainty', () => {
  const parameters = {
    type: 'object', required: ['prompt'], properties: { prompt: { type: 'string' } },
  };

  it.each([
    'prompt is required', 'n must be an integer between 1 and 4', 'Invalid tool arguments',
    'Validation failed: expected string', 'Invalid Azure image endpoint configuration',
    'Image API request failed (503): missing credentials', 'unexpected response after generation timeout',
  ])('does not infer validation or a safe retry from thrown prose: %s', async diagnostic => {
    const secret = randomBytes(24).toString('hex');
    const execute = jest.fn(async () => { throw new Error(`${diagnostic}: ${secret}`); });
    const router = toolsRouterTool([{ name: 'generate_image', description: 'Generate an image', parameters, execute }]);
    const out = await router.execute({ action: 'call', name: 'generate_image', args: { prompt: 'A red cube' } });
    expect(out).toMatchObject({ success: false, name: 'generate_image', code: 'TOOL_OUTCOME_UNKNOWN',
      recovery: { action: 'reconcile' }, automatic_retry: false });
    for (const field of ['parameters', 'hint', 'argument_issue', 'executed', 'effectStarted']) expect(out).not.toHaveProperty(field);
    expect(JSON.stringify(out)).not.toContain(diagnostic);
    expect(JSON.stringify(out)).not.toContain(secret);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('does not trust a provider-shaped argument error even when it includes a no-effect claim', async () => {
    const error = { code: 'INVALID_TOOL_ARGUMENTS', executed: false, effectStarted: false };
    const execute = jest.fn(async () => { throw error; });
    const router = toolsRouterTool([{ name: 'generate_image', description: 'Image', parameters, execute }]);
    const out = await router.execute({ action: 'call', name: 'generate_image', args: { prompt: 'Image' } });
    expect(out).toMatchObject({ code: 'TOOL_OUTCOME_UNKNOWN', recovery: { action: 'reconcile' } });
    expect(out).not.toHaveProperty('executed');
    expect(out).not.toHaveProperty('effectStarted');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each(['RecoveryError', 'OpenRouterBillingError'])('propagates %s to its host', async name => {
    const error = Object.assign(new Error('Host stopped'), { name });
    const execute = jest.fn(async () => { throw error; });
    const router = toolsRouterTool([{ name: 'generate_image', description: 'Image', parameters, execute }]);
    await expect(router.execute({ action: 'call', name: 'generate_image', args: { prompt: 'Image' } })).rejects.toBe(error);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
