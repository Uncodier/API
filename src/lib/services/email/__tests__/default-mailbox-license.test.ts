import { randomUUID } from 'node:crypto';
import { EmailConfigService } from '../EmailConfigService';
import { requireDefaultChannels } from '@/lib/billing/default-channels';
import { readRedisJson } from '@/lib/services/redis-json-cache';
import { decryptToken } from '@/lib/utils/token-decryption';

jest.mock('@/lib/billing/default-channels', () => ({ requireDefaultChannels: jest.fn() }));
jest.mock('@/lib/services/redis-json-cache', () => ({ readRedisJson: jest.fn(), writeRedisJson: jest.fn() }));
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn() } }));
jest.mock('@/lib/utils/token-decryption', () => ({ decryptToken: jest.fn() }));
beforeEach(() => jest.clearAllMocks());

it('denies a legacy mailbox before reading even cached credentials', async () => {
  const site = randomUUID(); jest.mocked(requireDefaultChannels).mockRejectedValueOnce(new Error('License unavailable'));
  await expect(EmailConfigService.getEmailConfig(site)).rejects.toThrow('License unavailable');
  expect(requireDefaultChannels).toHaveBeenCalledWith(site); expect(readRedisJson).not.toHaveBeenCalled(); expect(decryptToken).not.toHaveBeenCalled();
});
it('rechecks the license on every request, including after a cache hit', async () => {
  const site = randomUUID(), password = randomUUID();
  jest.mocked(requireDefaultChannels).mockResolvedValueOnce({ effective_plan: 'engine', channels: { connections: [] }, social_media: [], legacy_channels_allowed: true });
  jest.mocked(readRedisJson).mockResolvedValueOnce({ channels: { email: { email: 'team@example.test' } } }).mockResolvedValueOnce({ encryptedValue: randomUUID() });
  jest.mocked(decryptToken).mockReturnValueOnce(password);
  expect((await EmailConfigService.getEmailConfig(site)).email).toBe('team@example.test');
  jest.mocked(requireDefaultChannels).mockRejectedValueOnce(new Error('License unavailable'));
  await expect(EmailConfigService.getEmailConfig(site)).rejects.toThrow();
  expect(readRedisJson).toHaveBeenCalledTimes(2); expect(decryptToken).toHaveBeenCalledTimes(1);
});