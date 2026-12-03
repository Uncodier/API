import { createHash, randomUUID } from 'node:crypto';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { saveCloudScreenshot, readCloudScreenshot } from '../inspect-storage';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn() } }));

test('roundtrips the PostgREST bytea representation and binds the receipt digest, version and viewport', async () => {
  const id = randomUUID(), screenshot = Buffer.from([255, 216, 42, 255, 217]);
  const digest = createHash('sha256').update(screenshot).digest('hex');
  const encoded = `\\x${screenshot.toString('hex')}`;
  const table = { upsert: jest.fn().mockResolvedValue({ error: null }), select: jest.fn().mockReturnThis(),
    eq: jest.fn().mockReturnThis(), maybeSingle: jest.fn().mockResolvedValue({ data: { jpeg: encoded }, error: null }) };
  jest.mocked(supabaseAdmin.from).mockReturnValue(table as never);
  expect(await saveCloudScreenshot(id, 3, 'mobile', screenshot)).toBe(digest);
  expect(table.upsert).toHaveBeenCalledWith({ file_id: id, version: 3, viewport: 'mobile', digest, jpeg: encoded }, { onConflict: 'file_id,viewport' });
  expect(await readCloudScreenshot(id, 3, 'mobile', digest)).toEqual(screenshot);
  expect(table.eq.mock.calls).toEqual([['file_id', id], ['version', 3], ['viewport', 'mobile'], ['digest', digest]]);
  await expect(readCloudScreenshot(id, 3, 'mobile', 'a'.repeat(64))).rejects.toThrow('digest mismatch');
  await expect(saveCloudScreenshot(id, 3, 'mobile', Buffer.alloc(8))).rejects.toThrow('Invalid screenshot');
  expect(table.upsert).toHaveBeenCalledTimes(1);
});