import { wakeApprovedRoutedTemplate } from '../template-approval-event';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { getZavuTemplate } from '../templates';

const mockWake = jest.fn();
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn() } }));
jest.mock('../templates', () => ({ getZavuTemplate: jest.fn() }));
jest.mock('../../workflow/business-workflow-service', () => ({ BusinessWorkflowService: {
  getInstance: () => ({ wakeRoutedZavuTemplate: mockWake }),
} }));

const event = { senderId: 'sender', data: { templateId: 'template-a', previousStatus: 'pending', currentStatus: 'approved' } };
const owner = { workflow_id: 'workflow', run_id: '00000000-0000-4000-8000-000000000001' };
const receipt = { workflow_owner: owner, route: { connectionId: 'connection' },
  template: { id: 'template-a', name: 'routed-template', language: 'en' } };
const row = { id: 'message', conversations: { site_id: 'site' }, custom_data: { whatsapp_text_delivery: receipt } };
const settings = { select: jest.fn().mockReturnThis(), contains: jest.fn().mockReturnThis(), limit: jest.fn() };
const messages = { select: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(), in: jest.fn().mockReturnThis(), limit: jest.fn() };

beforeEach(() => {
  jest.clearAllMocks();
  mockWake.mockResolvedValue(undefined);
  settings.limit.mockResolvedValue({ data: [{ site_id: 'site' }] });
  messages.limit.mockResolvedValue({ data: [row] });
  (supabaseAdmin.from as jest.Mock).mockImplementation(table => table === 'settings' ? settings : messages);
});

it('signals the exact run for a scoped pending template without sending', async () => {
  await wakeApprovedRoutedTemplate(event, 'site');
  expect(settings.contains).toHaveBeenCalledWith('channels', { connections: [{ zavu_sender_id: 'sender' }] });
  expect(messages.eq).toHaveBeenCalledWith('custom_data->whatsapp_text_delivery->template->>id', 'template-a');
  expect(messages.eq).toHaveBeenCalledWith('custom_data->whatsapp_text_delivery->route->>provider', 'zavu');
  expect(messages.in).toHaveBeenCalledWith('custom_data->whatsapp_text_delivery->>state', ['pending', 'attempting']);
  expect(getZavuTemplate).not.toHaveBeenCalled();
  expect(mockWake).toHaveBeenCalledWith(owner, { message_id: 'message', template_id: 'template-a', connection_id: 'connection' });
});

it('only wakes a different site after Zavu confirms the exact routed template approval', async () => {
  messages.limit.mockResolvedValue({ data: [{ ...row, conversations: { site_id: 'other-site' } }] });
  const approved = { ...receipt.template, body: '', status: 'approved' as const, whatsapp: { status: 'approved' } };
  jest.mocked(getZavuTemplate).mockResolvedValueOnce({ ...approved, name: 'unrelated' })
    .mockResolvedValueOnce({ ...approved, whatsapp: { status: 'pending' } }).mockResolvedValueOnce(approved);
  await wakeApprovedRoutedTemplate(event, 'site');
  await wakeApprovedRoutedTemplate(event, 'site');
  expect(mockWake).not.toHaveBeenCalled();
  await wakeApprovedRoutedTemplate(event, 'site');
  expect(getZavuTemplate).toHaveBeenCalledWith('template-a');
  expect(mockWake).toHaveBeenCalledTimes(1);
});

it('ignores non-approvals, repeat approvals, ambiguous matches, and a foreign site', async () => {
  await wakeApprovedRoutedTemplate({ ...event, data: { ...event.data, currentStatus: 'rejected' } });
  await wakeApprovedRoutedTemplate({ ...event, data: { ...event.data, previousStatus: 'approved' } });
  await wakeApprovedRoutedTemplate(event, 'foreign');
  expect(messages.select).not.toHaveBeenCalled();
  messages.limit.mockResolvedValue({ data: [row, row] });
  await wakeApprovedRoutedTemplate(event);
  expect(mockWake).not.toHaveBeenCalled();
});

it('leaves unbound or already sent rows alone and surfaces transient signal errors', async () => {
  messages.limit.mockResolvedValueOnce({ data: [{ ...row, custom_data: { provider_message_id: 'sent', whatsapp_text_delivery: receipt } }] })
    .mockResolvedValueOnce({ data: [{ ...row, custom_data: { whatsapp_text_delivery: { ...receipt, workflow_owner: undefined } } }] });
  await wakeApprovedRoutedTemplate(event);
  await wakeApprovedRoutedTemplate(event);
  expect(mockWake).not.toHaveBeenCalled();
  mockWake.mockRejectedValueOnce(new Error('Temporal unavailable'));
  await expect(wakeApprovedRoutedTemplate(event)).rejects.toThrow('Temporal unavailable');
});