import { createHash } from 'node:crypto';
import { checkRateLimit } from '../security/upstash-rest';

// Restrict inputs to canonical public static asset paths, not credentialed URLs,
// redirect endpoints, query strings, or caller-selected transformations.
const sourcePattern = /^https:\/\/[a-z0-9.-]+\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.(?:svg|png|jpe?g|webp)$/i;
const transform = 'c_limit,f_webp,h_1600,w_1600';
type Receipt = { error: string } | { image_url: string; evidence: string; preview_verified: false };

export async function prepareCloudImage(source: string, siteId: string): Promise<Receipt> {
  const cloud = process.env.ARCHIVE_CLOUDINARY_CLOUD_NAME;
  const secret = process.env.ARCHIVE_CLOUDINARY_API_SECRET;
  const prefixes = (process.env.ARCHIVE_IMAGE_SOURCE_PREFIXES || '').split(',').map(s => s.trim())
    .filter(s => /^https:\/\/(?:[a-z0-9-]+\.)+[a-z]{2,}\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*$/.test(s));
  if (!cloud || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(cloud) || !secret || !prefixes.length) return { error: 'image_not_configured' };
  if (!sourcePattern.test(source) || source.length > 1500 || !prefixes.some(prefix => source.startsWith(prefix))) return { error: 'unsupported_image_source' };
  const quota = await checkRateLimit(`rate_limit:cloud-image:${siteId}`, 60, 3600);
  if (!quota.available || !quota.success) return { error: 'image_admission_unavailable' };
  const path = `${transform}/${source}`;
  const signature = createHash('sha256').update(path + secret).digest('base64url').slice(0, 32);
  const url = `https://res.cloudinary.com/${cloud}/image/fetch/s--${signature}--/${path}`;
  // Contact only the fixed CDN. Inspect a bounded prefix; this is not visual QA.
  try {
    const response = await fetch(url, { headers: { Range: 'bytes=0-11' }, redirect: 'error', signal: AbortSignal.timeout(8000), cache: 'no-store' });
    const reader = response.body?.getReader();
    if (!reader) return { error: 'image_unverified' };
    try {
      if (![200, 206].includes(response.status) || response.headers.get('content-type')?.split(';')[0] !== 'image/webp') return { error: 'image_unverified' };
      const header = Buffer.alloc(12);
      let offset = 0;
      while (offset < header.length) {
        const { done, value } = await reader.read();
        if (done) break;
        const bytes = value.subarray(0, header.length - offset);
        header.set(bytes, offset); offset += bytes.length;
      }
      if (header.toString('latin1', 0, 4) !== 'RIFF' || header.toString('latin1', 8) !== 'WEBP') return { error: 'image_unverified' };
      return { image_url: url, evidence: 'cdn_webp_header', preview_verified: false };
    } finally { await reader.cancel(); }
  } catch { return { error: 'image_unverified' }; }
}
