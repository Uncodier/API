import { urlToMarkdownTool } from '../../urlToMarkdown/assistantProtocol';
import { toolsRouterTool } from '../assistantProtocol';
import { fetchHtml } from '@/lib/utils/html-utils';

jest.mock('@/lib/services/embeddings-service', () => ({ EmbeddingsService: {} }));
jest.mock('puppeteer', () => ({}));
jest.mock('../screen-access', () => ({
  ...jest.requireActual('../screen-access'),
  loadToolScreenAccess: async () => ({ isAdmin: false, blockedScreens: [] }),
}));
jest.mock('@/lib/utils/html-utils', () => ({
  ...jest.requireActual('@/lib/utils/html-utils'), fetchHtml: jest.fn(),
}));

it('keeps named speech discovery separate from webpage conversion and executes each only on call', async () => {
  const audio = jest.fn(async () => ({ success: true }));
  const router = toolsRouterTool([urlToMarkdownTool(), { name: 'generate_audio',
    description: 'Generate audio from text', parameters: { type: 'object', properties: {} }, execute: audio }]);
  const search = structuredClone(await router.execute({ action: 'search', query: 'generate_audio text to speech' }));
  expect(search.tools.map((t: { name: string }) => t.name)).toEqual(['generate_audio']);
  expect(audio).not.toHaveBeenCalled();
  await router.execute({ action: 'call', name: 'generate_audio', args: {} });
  expect(audio).toHaveBeenCalledTimes(1);

  const describe = structuredClone(await router.execute({ action: 'describe', name: 'url_to_markdown' }));
  expect(describe.parameters).toMatchObject({ type: 'object', required: ['url'], properties: { url: { format: 'uri' } } });
  const invalid = await router.execute({ action: 'call', name: 'url_to_markdown', args: { url: 'not a URL' } });
  expect(invalid).toMatchObject({ success: false, result: { code: 'INVALID_TOOL_ARGUMENTS', effectStarted: false } });
  expect(fetchHtml).not.toHaveBeenCalled();

  const url = 'https://example.invalid/guide';
  jest.mocked(fetchHtml).mockResolvedValue('<html><head><title>Guide</title></head><body><h1>Guide</h1><p>Read <strong>this</strong> first.</p></body></html>');
  const converted = structuredClone(await router.execute({ action: 'call', name: 'url_to_markdown', args: { url } }));
  expect(converted).toMatchObject({ success: true, result: { url, title: 'Guide', markdown: '# Guide\n\nRead **this** first.' } });
  expect(fetchHtml).toHaveBeenCalledTimes(1);
  expect(fetchHtml).toHaveBeenCalledWith(url);
});