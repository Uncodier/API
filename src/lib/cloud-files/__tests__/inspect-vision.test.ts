import { randomBytes, randomUUID } from 'node:crypto';
import { describeCloudScreenshot } from '../inspect-vision';
import { createOpenRouterClient } from '@/lib/services/ai/openrouter';
import { getCustomerCapability, getCustomerOperationKey, withExecutionRouting } from '@/lib/services/ai/customer-routing';
import { CreditService } from '@/lib/services/billing/CreditService';
import { chargeOpenRouterUsage } from '@/lib/services/billing/openrouter-usage-billing';

jest.mock('@/lib/services/ai/openrouter', () => ({ ...jest.requireActual('@/lib/services/ai/openrouter'), createOpenRouterClient: jest.fn() }));
jest.mock('@/lib/integrations/openrouter/store', () => ({ resolveCustomerCredential: jest.fn() }));
jest.mock('@/lib/services/billing/CreditService', () => ({ CreditService: { PRICING: { FRAME_EXTRACTION: 0.1 }, validateCredits: jest.fn() } }));
jest.mock('@/lib/services/billing/openrouter-usage-billing', () => ({ chargeOpenRouterUsage: jest.fn() }));
jest.mock('@/lib/status/text-execution-observation', () => ({ observeCompletedTextRequest: (_model: string, request: () => Promise<unknown>) => request() }));

const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), randomBytes(128), Buffer.from([0xff, 0xd9])]);
const create = jest.fn();
const context = { siteId: randomUUID(), operationId: randomUUID(), authorize: jest.fn(async () => {}) };
const platform = { payer: 'platform' as const, siteId: context.siteId };
const customer = { ...platform, payer: 'customer' as const, connectionId: randomUUID(), policyVersion: 1, credentialVersion: 1 };
const response = (text: string) => ({ id: randomUUID(), usage: { cost: 0.02 }, choices: [{ finish_reason: 'stop', message: { content: text } }] });
const run = (payer: typeof customer | typeof platform = platform, image = jpeg) =>
  withExecutionRouting(payer, payer.siteId, () => describeCloudScreenshot(image, context));

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(CreditService.validateCredits).mockResolvedValue(true);
  jest.mocked(createOpenRouterClient).mockReturnValue({ chat: { completions: { create } } } as unknown as ReturnType<typeof createOpenRouterClient>);
});

it('sends only the captured JPEG to the scoped model and returns bounded, redacted feedback after settlement', async () => {
  const secret = randomBytes(32).toString('hex');
  const result = response(`Footer overlaps caption. Bearer ${secret}. ${jpeg.toString('base64')} ${'many words '.repeat(200)}`);
  create.mockResolvedValue(result);
  const text = await run();
  expect(text).toContain('Footer overlaps caption'); expect(text.length).toBeLessThan(1100);
  expect(text).not.toContain(secret); expect(text).not.toContain(jpeg.toString('base64'));
  expect(create.mock.calls[0][0].messages[1].content).toEqual([{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpeg.toString('base64')}`, detail: 'low' } }]);
  expect(chargeOpenRouterUsage).toHaveBeenCalledWith(expect.objectContaining({ eventId: context.operationId, siteId: context.siteId, generationId: result.id, usage: result.usage }));
});

it('never dispatches without the matching active payer, bounded JPEG, credits and current permission', async () => {
  expect(await describeCloudScreenshot(jpeg, context)).toMatch(/unavailable/);
  expect(await run({ ...platform, siteId: randomUUID() })).toMatch(/unavailable/);
  for (const bad of [Buffer.alloc(0), Buffer.alloc(4), Buffer.alloc(512 * 1024 + 1)]) expect(await run(platform, bad)).toMatch(/unavailable/);
  jest.mocked(CreditService.validateCredits).mockResolvedValueOnce(false);
  expect(await run()).toMatch(/unavailable/);
  context.authorize.mockRejectedValueOnce(new Error());
  expect(await run()).toMatch(/unavailable/);
  expect(create).not.toHaveBeenCalled(); expect(chargeOpenRouterUsage).not.toHaveBeenCalled();
});

it('uses the vision capability and a stable customer operation; never retries or falls back to platform settlement on rejection', async () => {
  let key: string | undefined, capability: string | undefined;
  create.mockImplementation(() => { key = getCustomerOperationKey(); capability = getCustomerCapability(); throw new Error('route unavailable'); });
  expect(await run(customer)).toMatch(/unavailable/);
  expect(key).toBe(`cloud-screenshot:${context.operationId}:0`); expect(capability).toBe('vision');
  expect(CreditService.validateCredits).not.toHaveBeenCalled(); expect(chargeOpenRouterUsage).not.toHaveBeenCalled();
  expect(create).toHaveBeenCalledTimes(1);
});

it('withholds uncertain, refused and incomplete output; records ambiguous platform failures only', async () => {
  create.mockResolvedValueOnce(response('sensitive success'));
  jest.mocked(chargeOpenRouterUsage).mockRejectedValueOnce(new Error('sensitive billing error'));
  create.mockRejectedValueOnce(new Error('sensitive timeout')).mockRejectedValueOnce({ status: 422 });
  const accepted = { generation_id: randomUUID(), usage: { cost: 0.01 } };
  create.mockRejectedValueOnce({ status: 422, error: accepted });
  create.mockResolvedValueOnce({ ...response(''), choices: [{ finish_reason: 'stop', message: { refusal: 'sensitive', content: 'declined' } }] });
  create.mockResolvedValueOnce({ ...response(''), choices: [{ finish_reason: 'length', message: { content: 'partial' } }] });
  for (let i = 0; i < 6; i++) expect(await run()).toMatch(/^Visual critique unavailable\../);
  expect(chargeOpenRouterUsage).toHaveBeenCalledTimes(5);
  expect(chargeOpenRouterUsage).toHaveBeenNthCalledWith(2, expect.objectContaining({ eventId: context.operationId, generationId: undefined, usage: undefined }));
  expect(chargeOpenRouterUsage).toHaveBeenNthCalledWith(3, expect.objectContaining({ generationId: accepted.generation_id, usage: accepted.usage }));
});