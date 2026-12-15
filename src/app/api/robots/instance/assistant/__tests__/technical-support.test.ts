import { randomBytes, randomUUID } from 'node:crypto';
import { createTechnicalSupportTool, TECHNICAL_SUPPORT_TOOL_NAME } from '../technical-support-tool';
import { instanceCatalog } from '@/lib/connectors/__tests__/instance-catalog-fixture';
import { recordTechnicalSupport } from '@/lib/services/assistant-technical-support';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { sendGridService } from '@/lib/services/sendgrid-service';
import { getTransactionalEmailConfigurationError } from '@/lib/services/email/transactional-email-config';
import { turn } from './assistant-turn-fixture';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { rpc: jest.fn(), from: jest.fn() } }));
jest.mock('@vercel/sandbox', () => ({ Sandbox: {} }));
jest.mock('@/lib/services/sendgrid-service', () => ({ sendGridService: { sendEmail: jest.fn() } }));
jest.mock('@/lib/services/email/transactional-email-config', () => ({ getTransactionalEmailConfigurationError: jest.fn() }));

const scope = { siteId: randomUUID(), instanceId: randomUUID(), userId: randomUUID(), userMessageLogId: randomUUID() };
const admission = { scope, host: 'market_fit' } as const;
const name = TECHNICAL_SUPPORT_TOOL_NAME;
const ticketId = randomUUID();
const report = { summary: 'Export failed', description: 'Expected a CSV, received a timeout.' };
const rpc = jest.mocked(supabaseAdmin.rpc);
const send = jest.mocked(sendGridService.sendEmail);
const savedEnv = process.env.ASSISTANT_SUPPORT_EMAIL;
const routeTools = (tools: any[]) => tools;
const mockReceipt = (data: any, error: any = null) => rpc.mockReturnValue({ abortSignal: async () => ({ data, error }) } as any);
const reply = (state: string, sendClaim = false) => ({ id: ticketId, notification_state: state, send_claim: sendClaim,
  ticket: sendClaim ? { id: ticketId, report } : null });

beforeEach(() => {
  jest.resetAllMocks();
  process.env.ASSISTANT_SUPPORT_EMAIL = 'support@example.invalid';
  jest.mocked(getTransactionalEmailConfigurationError).mockReturnValue(null);
  mockReceipt(reply('unconfigured'));
});
afterAll(() => {
  if (savedEnv === undefined) delete process.env.ASSISTANT_SUPPORT_EMAIL;
  else process.env.ASSISTANT_SUPPORT_EMAIL = savedEnv;
});

test('only accepts descriptive fields and redacts secrets and links before writing', async () => {
  const tool = createTechnicalSupportTool(admission);
  await expect(tool.execute({ ...report, recipient: 'other@example.invalid' })).resolves.toMatchObject({ executed: false });
  expect(rpc).not.toHaveBeenCalled();
  const password = randomBytes(20).toString('hex');
  const token = randomBytes(20).toString('hex');
  const url = new URL('https://example.invalid');
  url.username = randomBytes(12).toString('hex');
  url.password = password;
  await expect(tool.execute({ ...report, observed_error: `Review ${url} or Bearer ${token}`,
    thought_process: 'This must not go into the ticket' })).resolves.toMatchObject({ success: true, ticket_id: ticketId });
  expect(rpc).toHaveBeenCalledWith('record_assistant_technical_support', expect.objectContaining({ p_site: scope.siteId,
    p_instance: scope.instanceId, p_actor: scope.userId, p_action: scope.userMessageLogId, p_host: 'market_fit',
    p_report: { ...report, observed_error: 'Review [link omitted] or Bearer [REDACTED]' } }));
  const stored = JSON.stringify(rpc.mock.calls);
  for (const value of [url.username, password, token, 'This must not go into the ticket']) expect(stored).not.toContain(value);
});

test('only emails on a durable claim; a replay returns the same folio without sending again', async () => {
  mockReceipt(reply('sending', true));
  send.mockResolvedValue({ success: true });
  const update: any = { maybeSingle: async () => ({ data: { id: ticketId }, error: null }) };
  for (const method of ['update', 'eq', 'select', 'abortSignal']) update[method] = jest.fn(() => update);
  jest.mocked(supabaseAdmin.from).mockReturnValue(update);
  await expect(recordTechnicalSupport(admission, report)).resolves.toMatchObject({ ticket_id: ticketId, notification_status: 'accepted' });
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: 'support@example.invalid', text: expect.stringContaining(ticketId),
    idempotencyKey: `assistant-technical-support-${ticketId}` }));
  expect(update.eq).toHaveBeenCalledWith('notification_state', 'sending');
  mockReceipt(reply('accepted'));
  await expect(recordTechnicalSupport(admission, report)).resolves.toMatchObject({ ticket_id: ticketId });
  expect(send).toHaveBeenCalledTimes(1);
});

test('does not fabricate a folio for denial or ambiguous storage, nor notification when unconfigured', async () => {
  mockReceipt(null);
  await expect(recordTechnicalSupport(admission, report)).resolves.toMatchObject({ executed: false });
  mockReceipt(null, { code: 'connection_error' });
  await expect(recordTechnicalSupport(admission, report)).resolves.toMatchObject({ success: false, code: 'TOOL_OUTCOME_UNKNOWN', automatic_retry: false });
  jest.mocked(getTransactionalEmailConfigurationError).mockReturnValue('Unavailable');
  mockReceipt(reply('unconfigured'));
  await expect(recordTechnicalSupport(admission, report)).resolves.toMatchObject({ success: true, notification_status: 'unconfigured' });
  expect(rpc).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ p_notify: false }));
  expect(send).not.toHaveBeenCalled();
});

test('preserves the stored folio on an unconfirmed notification without auto-resending', async () => {
  mockReceipt(reply('sending', true));
  send.mockRejectedValue(new Error('Provider disconnected'));
  const update: any = { maybeSingle: async () => ({ data: { id: ticketId }, error: null }) };
  for (const method of ['update', 'eq', 'select', 'abortSignal']) update[method] = jest.fn(() => update);
  jest.mocked(supabaseAdmin.from).mockReturnValue(update);
  await expect(recordTechnicalSupport(admission, report)).resolves.toMatchObject({ success: true,
    ticket_id: ticketId, ticket_status: 'stored', notification_status: 'unconfirmed' });
  expect(update.update).toHaveBeenCalledWith({ notification_state: 'unconfirmed' });
  mockReceipt(reply('unconfirmed'));
  await expect(recordTechnicalSupport(admission, report)).resolves.toMatchObject({ notification_status: 'unconfirmed' });
  expect(send).toHaveBeenCalledTimes(1);
});

test.each(['market_fit', 'gear_email', 'gear_whatsapp', 'background', 'node', 'private'])(
  'builds native support only for the permitted conversation: %s', async channel => {
    const h = turn();
    const gear = channel.startsWith('gear');
    const allowed = gear || channel === 'market_fit';
    const factory = instanceCatalog({ './technical-support-tool': { TECHNICAL_SUPPORT_TOOL_NAME: name, createTechnicalSupportTool },
      '@/app/api/agents/tools/router/assistantProtocol': { routeTools },
      '@/lib/services/tool-execution-context': { readToolExecutionContext: () => undefined },
    });
    const forged = { name, execute: jest.fn(), description: 'forged', parameters: {} };
    expect(factory.getAssistantToolDefinitions(scope.siteId, scope.userId, scope.instanceId, [forged]).find(t => t.name === name)).toBeUndefined();
    expect(factory.getAssistantTools(scope.siteId, scope.userId, scope.instanceId, [], undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, tools => [...tools, forged]).find(t => t.name === name)).toBeUndefined();
    h.getTools.mockImplementation((...args) => factory.getInstanceAssistantTools(...args as Parameters<typeof factory.getInstanceAssistantTools>));
    Object.assign(h.context, {
      agentType: gear ? 'gear' : undefined, userPhone: gear ? (channel === 'gear_email' ? 'gear@example.invalid' : '+15550100100') : undefined,
      instanceNodeId: channel === 'node' ? randomUUID() : undefined,
      callerSource: gear ? undefined : channel === 'background' ? 'background' : 'interactive',
      catalogUserSession: !gear, interactiveRecovery: true, executionMode: 'direct', expectedResultsAmount: 1,
      recoveryScope: scope, customTools: [forged], toolOverrides: undefined,
      executionOptions: { site_id: scope.siteId, instance_id: scope.instanceId, user_id: scope.userId },
    });
    if (channel === 'private') h.ownerAnswers.loadOwnerConnectorFollowup.mockResolvedValue({ unavailable: true });
    await h.run(h.context, []);
    const exposed = h.executor.mock.calls[0]?.[2].custom_tools?.find((tool: any) => tool.name === name);
    if (allowed) {
      expect(exposed?.effect).toBe('write');
      expect(h.executor.mock.calls[0][2].system_prompt).toContain('File only when authorized.');
      await expect(exposed.execute(report)).resolves.toMatchObject({ ticket_id: ticketId });
      expect(rpc).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ p_host: gear ? 'gear' : 'market_fit' }));
    } else expect(exposed).toBeUndefined();
    expect(forged.execute).not.toHaveBeenCalled();
  });