import { attachSupportConnectorHost } from '@/lib/connectors/channel-command';
import { isAssignedChannelCommand } from '@/lib/connectors/channel-command-row';
jest.mock('@/lib/connectors/channel-command', () => ({ attachSupportConnectorHost: jest.fn() }));
jest.mock('@/lib/connectors/channel-command-row', () => ({ isAssignedChannelCommand: jest.fn(async () => true) }));
const claimInboundCommand = jest.fn();
const bindInboundCommand = jest.fn();
const submitCommand = jest.fn();
const getCommandDbUuid = jest.fn();
const waitForCommandCompletion = jest.fn();
jest.mock('../inbound-command-idempotency', () => ({ claimInboundCommand: (...a: any[]) => claimInboundCommand(...a), bindInboundCommand: (...a: any[]) => bindInboundCommand(...a) }));
jest.mock('../command-runtime', () => ({ commandService: { submitCommand: (...a: any[]) => submitCommand(...a) },
  getCommandDbUuid: (...a: any[]) => getCommandDbUuid(...a), waitForCommandCompletion: (...a: any[]) => waitForCommandCompletion(...a) }));
jest.mock('@/lib/agentbase', () => ({ CommandFactory: { createCommand: (c: any) => c } }));
jest.mock('@/lib/services/customer-support-tool-catalog', () => ({ buildCustomerSupportTools: () => [], messageNativeDefinitions: () => [] }));
jest.mock('../agent-data', () => ({ isValidUUID: (v: unknown) => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v) }));
jest.mock('../cors', () => ({ corsHeaders: () => ({}) }));
import { generateSupportReply } from '../generate';
const id = '11111111-1111-4111-8111-111111111111';
const input = { effectiveSiteId: id, effectiveAgentId: id, effectiveUserId: id, connectionId: 'connection', originMessageId: 'origin' };
beforeEach(() => {
  jest.clearAllMocks();
  claimInboundCommand.mockResolvedValue({ state: 'claimed', token: 'owner' });
  bindInboundCommand.mockResolvedValue(undefined);
  submitCommand.mockResolvedValue('alias');
  getCommandDbUuid.mockResolvedValue(id);
  waitForCommandCompletion.mockResolvedValue({ command: { id, status: 'completed', site_id: id, agent_id: id, user_id: id }, dbUuid: id, completed: true });
});
it('persists command identity before waiting for execution', async () => {
  expect(await generateSupportReply(input)).toMatchObject({ effectiveDbUuid: id });
  expect(submitCommand).toHaveBeenCalledTimes(1);
  expect(bindInboundCommand).toHaveBeenCalledWith({ siteId: id, connectionId: 'connection', originMessageId: 'origin' }, 'owner', id);
  expect(bindInboundCommand.mock.invocationCallOrder[0]).toBeLessThan(waitForCommandCompletion.mock.invocationCallOrder[0]);
});
it('retries poll recorded UUID without creating or binding a new command', async () => {
  claimInboundCommand.mockResolvedValue({ state: 'reuse', commandId: id });
  expect(await generateSupportReply({ ...input, connectorHost: {} })).toMatchObject({ effectiveDbUuid: id });
  expect(attachSupportConnectorHost).not.toHaveBeenCalled();
  expect(isAssignedChannelCommand).toHaveBeenCalledWith(id, id, id, id);
  expect(submitCommand).not.toHaveBeenCalled();
  expect(bindInboundCommand).not.toHaveBeenCalled();
  expect(waitForCommandCompletion).toHaveBeenCalledWith(id);
});
it('busy, store unavailable and missing scope fail before submission', async () => {
  claimInboundCommand.mockResolvedValue({ state: 'busy' });
  expect((await generateSupportReply(input) as Response).status).toBe(503);
  claimInboundCommand.mockRejectedValue(new Error('offline'));
  expect((await generateSupportReply(input) as Response).status).toBe(503);
  expect((await generateSupportReply({ ...input, connectionId: undefined }) as Response).status).toBe(503);
  expect(submitCommand).not.toHaveBeenCalled();
});
it('binding ambiguity blocks results rather than processing untracked execution', async () => {
  bindInboundCommand.mockRejectedValue(new Error('offline'));
  expect((await generateSupportReply(input) as Response).status).toBe(503);
  expect(waitForCommandCompletion).not.toHaveBeenCalled();
});
it('does not reuse a command from a different account or agent', async () => {
  claimInboundCommand.mockResolvedValue({ state: 'reuse', commandId: id });
  waitForCommandCompletion.mockResolvedValue({ command: { id, status: 'completed', site_id: 'other' }, dbUuid: id, completed: true });
  expect((await generateSupportReply(input) as Response).status).toBe(503);
  expect(submitCommand).not.toHaveBeenCalled();
});

it('only a fresh submission with a resolved host receives gateway + private review', async () => {
  await generateSupportReply(input);
  expect(submitCommand.mock.calls[0][0].tools).toEqual([]);
  const connectorHost = { siteId: id, agentId: id, resolve: jest.fn().mockResolvedValue({siteId:id,agentId:id,userId:id,audience:'member'}) };
  await generateSupportReply({ ...input, connectorHost });
  const command = submitCommand.mock.calls[1][0];
  expect(command.tools.map((t: any) => t.function.name)).toEqual(['support_connectors', 'request_connector_review']);
  expect(attachSupportConnectorHost).toHaveBeenCalledWith(command, connectorHost);
  expect(command).not.toHaveProperty('connectorHost');
});

it('rejects a recovered command with forged metadata or an agent restored only from prompt text', async () => {
  claimInboundCommand.mockResolvedValue({ state: 'reuse', commandId: id });
  const converted = { id, site_id: id, agent_id: id, user_id: id, metadata: { dbUuid: id } };
  waitForCommandCompletion.mockResolvedValueOnce({ command: { ...converted, id: 'other' }, dbUuid: id, completed: true });
  expect((await generateSupportReply(input) as Response).status).toBe(503);
  expect(isAssignedChannelCommand).not.toHaveBeenCalled();
  waitForCommandCompletion.mockResolvedValueOnce({ command: converted, dbUuid: id, completed: true });
  jest.mocked(isAssignedChannelCommand).mockResolvedValueOnce(false);
  expect((await generateSupportReply(input) as Response).status).toBe(503);
  expect(isAssignedChannelCommand).toHaveBeenCalledWith(id, id, id, id);
  expect(attachSupportConnectorHost).not.toHaveBeenCalled();
});

it.each(['anonymous','verified'])('does not advertise provider execution to a %s audience', async audience => {
  const connectorHost={siteId:id,agentId:id,resolve:async()=>({siteId:id,agentId:id,audience})};
  await generateSupportReply({...input,connectorHost});
  expect(submitCommand.mock.calls[0][0].tools.map((t:any)=>t.function.name)).toEqual(['request_connector_review']);
});
