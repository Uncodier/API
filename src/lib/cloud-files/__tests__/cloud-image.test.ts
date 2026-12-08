import { randomBytes } from 'node:crypto';
import { prepareCloudImage } from '../cloud-image';
import { checkRateLimit } from '../../security/upstash-rest';

jest.mock('../../security/upstash-rest', () => ({ checkRateLimit: jest.fn() }));
const source = 'https://illustrations.example.test/assets/mail.svg';
const originalFetch = global.fetch;
const originalEnv = process.env;
const request = jest.fn();
beforeEach(() => {
  process.env = { ...originalEnv, ARCHIVE_CLOUDINARY_CLOUD_NAME: 'test-assets', ARCHIVE_CLOUDINARY_API_SECRET: randomBytes(32).toString('hex'), ARCHIVE_IMAGE_SOURCE_PREFIXES: 'https://illustrations.example.test/assets/' };
  global.fetch = request; request.mockReset();
  jest.mocked(checkRateLimit).mockResolvedValue({ available: true, configured: true, success: true, limit: 60, remaining: 59, reset: 0 });
});
afterEach(() => { process.env = originalEnv; global.fetch = originalFetch; });

it('returns only a scoped signed WebP URL and precise evidence, not a visual verdict', async () => {
  request.mockResolvedValue(new Response('RIFFxxxxWEBP', { status: 206, headers: { 'content-type': 'image/webp' } }));
  const result = await prepareCloudImage(source, 'site');
  expect(result).toEqual({ image_url: expect.stringMatching(/^https:\/\/res\.cloudinary\.com\/test-assets\/image\/fetch\/s--[a-zA-Z0-9_-]{32}--\/c_limit,f_webp,h_1600,w_1600\//), evidence: 'cdn_webp_header', preview_verified: false });
  expect(request).toHaveBeenCalledWith(expect.stringContaining(source), expect.objectContaining({ redirect: 'error' }));
  expect(JSON.stringify(result)).not.toContain(process.env.ARCHIVE_CLOUDINARY_API_SECRET!);
});
it.each([source + '?token=x', source.replace('/assets/', '/assets/../private/'), source.replace('example.test', 'example.test.evil.test'), 'http://localhost/a.svg', source.replace('mail.svg','mail.html')])('rejects unapproved inputs before fetch: %s', async url => {
  expect(await prepareCloudImage(url, 'site')).toEqual({ error: 'unsupported_image_source' });
  expect(request).not.toHaveBeenCalled();
});
it.each([[404, 'text/html', 'not found'], [200, 'image/webp', '<html>error'], [200, 'text/html', 'RIFFxxxxWEBP']])('does not issue receipts for invalid CDN responses', async (status, mime, body) => {
  request.mockResolvedValue(new Response(String(body), { status: Number(status), headers: { 'content-type': String(mime) } }));
  expect(await prepareCloudImage(source, 'site')).toEqual({ error: 'image_unverified' });
});
it('fails closed without quota or configuration', async () => {
  jest.mocked(checkRateLimit).mockResolvedValueOnce({ available: false, configured: false, success: true, limit: 60, remaining: 60, reset: 0 });
  expect(await prepareCloudImage(source, 'site')).toEqual({ error: 'image_admission_unavailable' });
  delete process.env.ARCHIVE_CLOUDINARY_API_SECRET;
  expect(await prepareCloudImage(source, 'site')).toEqual({ error: 'image_not_configured' });
  expect(request).not.toHaveBeenCalled();
});
