import { createHash } from 'node:crypto';
import { supabaseAdmin } from '@/lib/database/supabase-client';

export type CloudViewport = 'desktop' | 'mobile';
const maxBytes = 512 * 1024;

function jpegDigest(image: Buffer) {
  if (image.length < 4 || image.length > maxBytes || image.readUInt16BE(0) !== 0xffd8 ||
    image.readUInt16BE(image.length - 2) !== 0xffd9) throw new Error('Invalid screenshot');
  return createHash('sha256').update(image).digest('hex');
}

/** Internal only. Callers must authorize an exact revision before accessing this cache. */
export async function saveCloudScreenshot(fileId: string, version: number, viewport: CloudViewport, image: Buffer) {
  const digest = jpegDigest(image);
  const { error } = await supabaseAdmin.from('cloud_file_screenshots').upsert({
    file_id: fileId, version, viewport, digest, jpeg: `\\x${image.toString('hex')}`,
  }, { onConflict: 'file_id,viewport' });
  if (error) throw new Error('Screenshot storage unavailable');
  return digest;
}

export async function readCloudScreenshot(fileId: string, version: number, viewport: CloudViewport, digest: string) {
  const { data, error } = await supabaseAdmin.from('cloud_file_screenshots').select('jpeg')
    .eq('file_id', fileId).eq('version', version).eq('viewport', viewport).eq('digest', digest).maybeSingle();
  if (error) throw new Error('Screenshot storage unavailable');
  if (!data) return null;
  if (typeof data.jpeg !== 'string' || data.jpeg.length > 2 + maxBytes * 2 || !data.jpeg.startsWith('\\x')) {
    throw new Error('Invalid screenshot');
  }
  const image = Buffer.from(data.jpeg.slice(2), 'hex');
  if (jpegDigest(image) !== digest) throw new Error('Screenshot digest mismatch');
  return image;
}