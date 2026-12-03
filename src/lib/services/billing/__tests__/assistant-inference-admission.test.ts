import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { CreditService, InsufficientCreditsError } from '../CreditService';
import { supabaseAdmin } from '@/lib/database/supabase-client';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { rpc: jest.fn() } }));
jest.mock('@/lib/services/sendgrid-service', () => ({}));
jest.mock('@/lib/services/email/EmailSendService', () => ({}));

const rpc = supabaseAdmin.rpc as jest.Mock;
afterEach(() => jest.restoreAllMocks());

it('rejects confirmed shortfalls and retains the existing owner notification', async () => {
  const notifier = CreditService as unknown as {
    notifyInsufficientCredits(site: string, required: number, available: number): Promise<void>;
  };
  const notify = jest.spyOn(notifier, 'notifyInsufficientCredits').mockResolvedValue(undefined);
  rpc.mockResolvedValue({ data: { admitted: false, available: .01, required: .031 }, error: null });
  await expect(CreditService.requireAssistantInferenceCredits('site')).rejects.toThrow(InsufficientCreditsError);
  expect(rpc).toHaveBeenCalledWith('check_assistant_inference_credits', { p_site_id: 'site' });
  expect(notify).toHaveBeenCalledWith('site', .031, .01);
});

it.each([{data:null,error:{}}, {data:{admitted:true}}, {data:{admitted:'false',available:1,required:.001}}])(
  'does not dispatch or report shortage on unavailable or malformed admission', async result => {
    rpc.mockResolvedValue(result);
    await expect(CreditService.requireAssistantInferenceCredits('site')).rejects.toThrow('Unable to verify');
  });

it('checks settlement, repeated admission, funding, reconciliation and permissions in local PostgreSQL', () => {
  execFileSync(process.execPath, [resolve(__dirname, 'assistant-inference-admission-runner.mjs')], { timeout: 30000 });
}, 35000);
