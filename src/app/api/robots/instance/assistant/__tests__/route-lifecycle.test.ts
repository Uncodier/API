import { InsufficientCreditsError } from '@/lib/services/billing/credit-exhaustion-message';
import { NextRequest } from 'next/server';
import { assertToolScreenAccess, ToolScreenAccessDenied, ToolScreenAccessUnavailable } from '@/app/api/agents/tools/router/screen-access';
import { resolveAssistantSkillSelection } from '../skill-selection';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { CreditService } from '@/lib/services/billing/CreditService';
import { start } from 'workflow/api';
import { confirmRecordTrash } from '../confirm-record-trash';
jest.mock('../confirm-record-trash', () => ({ ...jest.requireActual('../confirm-record-trash'), confirmRecordTrash: jest.fn() }));
import { firstAskInstanceId } from '../ask-submission';
import { scheduleNewAskTitle } from '../new-ask-title';
jest.mock('../new-ask-title', () => ({ ...jest.requireActual('../new-ask-title'), scheduleNewAskTitle: jest.fn() }));
import { resetRequirementOnUserAction } from '@/lib/services/requirement-cron-reset';
import { runAssistantWorkflow } from '../workflow';
import { insertUserActionLog, markRemoteInstanceError } from '../user-message-log';
import { POST } from '../route';
import { assistantInstanceAccess } from '@/lib/security/assistant-instance-access';
jest.mock('@/lib/security/assistant-instance-access', () => ({ assistantInstanceAccess: jest.fn() }));
import { POST as scopedAssistant } from '../connector/route';
import { normalizePublishToolOverrides } from '../publish-tool-overrides';
import { canToolPrincipalAccessSite, resolveToolRequestPrincipal } from '@/lib/security/tool-request-principal';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn() } }));
jest.mock('@/lib/services/billing/CreditService', () => ({ CreditService: { requireAssistantInferenceCredits: jest.fn() } }));
jest.mock('workflow/api', () => ({ start: jest.fn() }));
jest.mock('../workflow', () => ({ runAssistantWorkflow: jest.fn() }));
jest.mock('@/lib/services/requirement-cron-reset', () => ({ resetRequirementOnUserAction: jest.fn() }));
jest.mock('../user-message-log', () => ({
  insertUserActionLog: jest.fn(), markRemoteInstanceError: jest.fn(), withRetries: (fn: () => unknown) => fn(),
}));
jest.mock('../publish-tool-overrides', () => ({ normalizePublishToolOverrides: jest.fn(() => ({})) }));
jest.mock('../skill-selection', () => {
  const { z } = jest.requireActual('zod');
  return { assistantSkillSelectionSchema: z.object({ skill_mode: z.enum(['auto','required']).default('auto'), skill_slugs: z.array(z.string()).default([]) }), approvedCommunityImport: () => null,
    resolveAssistantSkillSelection: jest.fn(async () => ({ skill_mode: 'auto', skills: [] })) };
});
jest.mock('@/app/api/agents/tools/router/screen-access', () => ({
  ...jest.requireActual('@/app/api/agents/tools/router/screen-access'), assertToolScreenAccess: jest.fn(),
}));
jest.mock('@/lib/security/site-access', () => ({ canAccessSite: jest.fn() }));
jest.mock('@/lib/services/site-skill-access', () => ({ isSiteSkillManager: jest.fn() }));
jest.mock('@/lib/security/tool-request-principal', () => ({ canToolPrincipalAccessSite: jest.fn(), resolveToolRequestPrincipal: jest.fn() }));

jest.mock('@/lib/connectors/account-access', () => ({ getVisibleConnector: jest.fn() }));
import { getVisibleConnector } from '@/lib/connectors/account-access';

const INSTANCE = '00000000-0000-4000-8000-000000000001';
const SITE = '00000000-0000-4000-8000-000000000002';
const USER = '00000000-0000-4000-8000-000000000003';
const LOG = '00000000-0000-4000-8000-000000000004';
const request = (body: unknown) => new NextRequest('https://example.com/api/robots/instance/assistant', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const payload = { instance_id: INSTANCE, site_id: SITE, user_id: USER, message: 'Repeated question', request_id: 'request-2' };

beforeEach(() => {
  jest.clearAllMocks();
  (resolveToolRequestPrincipal as jest.Mock).mockResolvedValue({ internal: true, userId: null, siteId: null });
  (canToolPrincipalAccessSite as jest.Mock).mockResolvedValue(true);
  (assistantInstanceAccess as jest.Mock).mockResolvedValue(200);
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  (CreditService.requireAssistantInferenceCredits as jest.Mock).mockResolvedValue(undefined);
  (insertUserActionLog as jest.Mock).mockReset().mockImplementation(async ({ actionId }) => ({ id: actionId ?? LOG }));
  (markRemoteInstanceError as jest.Mock).mockResolvedValue(undefined);
  (resetRequirementOnUserAction as jest.Mock).mockResolvedValue(undefined);
  (supabaseAdmin.from as jest.Mock).mockImplementation((table: string) => {
    const query: any = {};
    for (const name of ['select', 'eq', 'insert']) query[name] = jest.fn(() => query);
    const data = table === 'sites' ? { id: SITE, user_id: USER }
      : { id: INSTANCE, site_id: SITE, user_id: USER, status: 'error', updated_at: '2026-01-01T00:00:00Z' };
    query.maybeSingle = query.single = jest.fn(async () => ({ data: query.insert.mock.calls.length ? { ...data, id: query.insert.mock.calls[0][0].id ?? INSTANCE } : data, error: null }));
    return query;
  });
  (start as jest.Mock).mockResolvedValue({ runId: 'run', status: Promise.resolve('completed'),
    returnValue: Promise.resolve({ assistant_response: 'Answer' }) });
});
afterEach(() => jest.restoreAllMocks());

it.each([new ToolScreenAccessDenied(), new ToolScreenAccessUnavailable()])(
  'does not load or start a required skill without verified access ($code)', async error => {
    jest.mocked(resolveToolRequestPrincipal).mockResolvedValue({ internal: false, userSession: true, userId: USER, siteId: null });
    jest.mocked(assertToolScreenAccess).mockRejectedValueOnce(error);
    const result = await POST(request({ ...payload, skill_mode: 'required', skill_slugs: ['writer'] }));
    expect(assertToolScreenAccess).toHaveBeenCalledWith('skill_lookup', { siteId: SITE, userId: USER });
    expect(result.status).toBe(error.status);
    expect(await result.json()).toMatchObject({ execution_started: false, error: { code: error.code } });
    expect(resolveAssistantSkillSelection).not.toHaveBeenCalled();
    expect(insertUserActionLog).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

it('persists a fresh turn before workflow start and sends its ID through the SSE acknowledgement', async () => {
  const response = await POST(request(payload));
  const body = await response.text();
  expect(insertUserActionLog).toHaveBeenCalledWith(expect.objectContaining({
    instanceId: INSTANCE, siteId: SITE, actionId: expect.any(String),
    details: expect.objectContaining({ request_id: 'request-2', status: 'running' }),
  }));
  expect((insertUserActionLog as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan((start as jest.Mock).mock.invocationCallOrder[0]);
  expect(resetRequirementOnUserAction).not.toHaveBeenCalled();
  expect((start as jest.Mock).mock.calls[0][1][13]).toMatchObject({ userMessageLogId: (insertUserActionLog as jest.Mock).mock.lastCall![0].actionId ?? LOG });
  expect((start as jest.Mock).mock.calls[0][1][13].executionMode).toBe('direct');
  expect(insertUserActionLog).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ execution_mode: 'direct' }) }));
  expect(body).toContain(`"user_log_id":"${(insertUserActionLog as jest.Mock).mock.lastCall![0].actionId}"`);
  expect(body).toContain('event: completed');
});

it('persists an explicit harness request without bypassing the existing workflow admission', async () => {
  const response = await POST(request({ ...payload, execution_mode: 'harness' }));
  await response.text();
  expect((start as jest.Mock).mock.calls[0][1][13]).toMatchObject({ userMessageLogId: (insertUserActionLog as jest.Mock).mock.lastCall![0].actionId ?? LOG, executionMode: 'harness' });
  expect(insertUserActionLog).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ execution_mode: 'harness' }) }));
  expect(resetRequirementOnUserAction).not.toHaveBeenCalled();
});

it.each(['continúa', 'Pick up the accelerator research where we left off', 'What is left?', 'Do not start anything'])('admits tools, not a plan execution, regardless of the wording: %s', async message => {
  (resolveToolRequestPrincipal as jest.Mock).mockResolvedValue({ internal:false, userId:USER, userSession:true });
  const context = JSON.stringify({ mediaType: 'text', output_type: 'text', requirements: [], records: [],
    recordContextOmittedIds: [], parameters: {}, selected_context: { leads: [], records: [] } });
  const response = await POST(request({ ...payload, message, context, system_prompt:'answer', resumePlanId:LOG }));
  expect(response.status).toBe(200);
  const options = (start as jest.Mock).mock.lastCall![1][13];
  expect(options).toMatchObject({ executionMode:'direct', planControlSession:true, modelProfile:'instance-assistant' });
  expect(options).not.toHaveProperty('resumePlanId');
  expect((insertUserActionLog as jest.Mock).mock.lastCall![0].details).toMatchObject({execution_mode:'direct', plan_control_session:true});
});

it.each([{ execution_mode:'harness' }, { system_prompt:'generate image' }, { tools:[{name:'start_plan'}] }, { use_sdk_tools:true },
  { context:JSON.stringify({ selected_context:{records:[LOG]} }) }, { context:'not-json' }, { tool_overrides:{} }, { connector_id_hint:LOG }])(
  'does not grant plan controls from a client flag outside plain owner Ask: %j', async extra => {
    (resolveToolRequestPrincipal as jest.Mock).mockResolvedValue({ internal:false, userId:USER, userSession:true });
    const response = await POST(request({...payload, message:'continue', resumePlanId:LOG, planControlSession:true, plan_control_session:true, ...extra}));
    expect(response.status).toBe(200);
    expect((start as jest.Mock).mock.lastCall![1][13]).not.toHaveProperty('planControlSession');
    expect((insertUserActionLog as jest.Mock).mock.lastCall![0].details).not.toHaveProperty('plan_control_session');
    expect((start as jest.Mock).mock.lastCall![1][13]).not.toHaveProperty('resumePlanId');
  });

it.each([{internal:true,userId:USER}, {internal:false,userId:USER},
  {internal:false,userSession:true as const,userId:LOG}])('never grants plan controls to services, keys or a non-owner: %j', async principal => {
  jest.mocked(resolveToolRequestPrincipal).mockResolvedValue({ ...principal, siteId:SITE });
  expect((await POST(request({ ...payload, planControlSession:true, plan_control_session:true }))).status).toBe(200);
  expect((start as jest.Mock).mock.lastCall![1][13]).not.toHaveProperty('planControlSession');
  expect((insertUserActionLog as jest.Mock).mock.lastCall![0].details).not.toHaveProperty('plan_control_session');
});

it('only a fresh, owner-scoped Ask can confirm a record trash; background and selected accounts cannot', async () => {
  const body = {...payload, message:`Confirm trash ${LOG} in ${SITE}`};
  expect((await POST(request(body))).status).toBe(403);
  jest.mocked(resolveToolRequestPrincipal).mockResolvedValue({internal:false,userId:USER,siteId:SITE,userSession:true});
  expect((await POST(request({...body, connector_id_hint:LOG}))).status).toBe(403);
  expect((await POST(request({...body, message:`Confirm trash ${LOG} in ${LOG}`}))).status).toBe(403);
  expect((await POST(request({...body, execution_mode:'harness'}))).status).toBe(403);
  expect(confirmRecordTrash).not.toHaveBeenCalled();expect(start).not.toHaveBeenCalled();
  jest.mocked(confirmRecordTrash).mockResolvedValueOnce(new Response('{}') as never);
  expect((await POST(request(body))).status).toBe(200);
  expect(confirmRecordTrash).toHaveBeenCalledWith(expect.anything(),{actor:USER,siteId:SITE,instanceId:INSTANCE,recordId:LOG,actionId:expect.any(String)});
  expect(start).not.toHaveBeenCalled();
});

it('rejects unknown execution modes before admitting an action', async () => {
  const response = await POST(request({ ...payload, execution_mode: 'unrestricted' }));
  expect(response.status).toBe(400);
  expect(start).not.toHaveBeenCalled();
  expect(insertUserActionLog).not.toHaveBeenCalled();
});

it.each([
  [{ system_prompt: 'plan' }, 'harness'],
  [{ system_prompt: 'plan', execution_mode: 'direct' }, 'direct'],
])('preserves explicit legacy plan intent unless a direct mode is supplied: %j', async (extra, mode) => {
  const response = await POST(request({ ...payload, ...extra }));
  await response.text();
  expect((start as jest.Mock).mock.calls[0][1][13].executionMode).toBe(mode);
});

it('uses the same lifecycle for a newly created session', async () => {
  const response = await POST(request({ site_id: SITE, message: 'New question' }));
  const body = await response.text();
  expect(response.status).toBe(200);
  expect(body).toContain('event: accepted');
  expect(body).toContain('event: completed');
  expect(resetRequirementOnUserAction).not.toHaveBeenCalled();
  expect((start as jest.Mock).mock.calls[0][1][13]).toMatchObject({ userMessageLogId: (insertUserActionLog as jest.Mock).mock.lastCall![0].actionId ?? LOG });
});

it('schedules the optional title only for a newly created, admitted, signed-in direct Ask', async () => {
  const first = { ...payload, instance_id: undefined, user_id: LOG };
  await (await POST(request(first))).text(); // internal caller
  jest.mocked(resolveToolRequestPrincipal).mockResolvedValue({ internal: false, userId: USER, siteId: SITE, userSession: true });
  for (const body of [payload, { ...first, execution_mode: 'harness' }, { ...first, message: `Read /records/${LOG}` }]) {
    expect(await (await POST(request(body))).text()).toContain('event: accepted');
  }
  jest.mocked(start).mockRejectedValueOnce(new Error('start unconfirmed'));
  expect((await POST(request(first))).status).toBe(503);
  expect(scheduleNewAskTitle).not.toHaveBeenCalled();

  const req = request(first);
  expect(await (await POST(req)).text()).toContain('event: completed');
  expect(scheduleNewAskTitle).toHaveBeenCalledTimes(1);
  expect(scheduleNewAskTitle).toHaveBeenCalledWith(req, { instanceId: firstAskInstanceId(SITE, USER, false, first.request_id),
    siteId: SITE, userId: USER, createdRevision: '2026-01-01T00:00:00Z' }, first.message);
});

it.each([INSTANCE, undefined])('admits bulk leads only from a verified user session (%s)', async instance_id => {
  for (const userSession of [undefined, true] as const) {
    (resolveToolRequestPrincipal as jest.Mock).mockResolvedValue({ internal: false, userId: USER, siteId: null, userSession });
    expect((await POST(request({ ...payload, instance_id, leadBulkUserSession: true, lead_bulk_user_session: true, catalogUserSession:true }))).status).toBe(200);
    const action = (insertUserActionLog as jest.Mock).mock.lastCall![0];
    const options = (start as jest.Mock).mock.lastCall![1][13];
    expect(action.details.lead_bulk_user_session).toBe(userSession);
    expect(options.leadBulkUserSession).toBe(userSession);
    expect(options.catalogUserSession).toBe(userSession);
  }
});

it('does not grant catalog reads to a plan, even with a verified user session', async () => {
  (resolveToolRequestPrincipal as jest.Mock).mockResolvedValue({ internal:false, userId:USER, siteId:null, userSession:true });
  const response = await POST(request({ ...payload, execution_mode:'harness', catalogUserSession:true }));
  expect(response.status).toBe(200);
  expect((start as jest.Mock).mock.lastCall![1][13].catalogUserSession).toBeUndefined();
});

it.each([INSTANCE, undefined])('uses the authenticated actor instead of body/instance owner on %s', async instance_id => {
  const actor = '00000000-0000-4000-8000-000000000006';
  (resolveToolRequestPrincipal as jest.Mock).mockResolvedValue({ internal: false, userId: actor, siteId: SITE });
  const response = await POST(request({ ...payload, instance_id }));
  expect(response.status).toBe(200);
  await response.text();
  expect((start as jest.Mock).mock.calls[0][1][3]).toBe(actor);
  expect(insertUserActionLog).toHaveBeenCalledWith(expect.objectContaining({ userId: actor }));
});

it('rejects missing principal and cross-site access before workflow or credit side effects', async () => {
  (resolveToolRequestPrincipal as jest.Mock).mockResolvedValue(null);
  expect((await POST(request(payload))).status).toBe(401);
  (resolveToolRequestPrincipal as jest.Mock).mockResolvedValue({ internal: false, userId: USER, siteId: SITE });
  (canToolPrincipalAccessSite as jest.Mock).mockResolvedValue(false);
  expect((await POST(request(payload))).status).toBe(403);
  expect(start).not.toHaveBeenCalled();
  expect(insertUserActionLog).not.toHaveBeenCalled();
  expect(CreditService.requireAssistantInferenceCredits).not.toHaveBeenCalled();
});

it('persists the initiating node identity with the trusted user action', async () => {
  const nodeId = '00000000-0000-4000-8000-000000000005';
  const response = await POST(request({ ...payload, instance_node_id: nodeId }));
  await response.text();
  expect(insertUserActionLog).toHaveBeenCalledWith(expect.objectContaining({
    details: expect.objectContaining({ instance_node_id: nodeId, status: 'running' }),
  }));
  expect((start as jest.Mock).mock.calls[0][1][9]).toBe(nodeId);
});

it.each([
  'What is the requirement status?',
  'Change the requirement title to Updated title',
  'reintenta',
])('persists the trusted action then starts the interactive workflow without implicit recovery: %s', async message => {
  let finishPersistence!: (action: { id: string }) => void;
  let persistenceStarted!: () => void;
  const started = new Promise<void>(resolve => { persistenceStarted = resolve; });
  (insertUserActionLog as jest.Mock).mockImplementationOnce(() => {
    persistenceStarted();
    return new Promise<{ id: string }>(resolve => { finishPersistence = resolve; });
  });
  const pendingResponse = POST(request({ ...payload, message }));
  await started;
  expect(insertUserActionLog).toHaveBeenCalledWith(expect.objectContaining({
    instanceId: INSTANCE, siteId: SITE, message, actionId: expect.any(String),
  }));
  expect(start).not.toHaveBeenCalled();
  expect(resetRequirementOnUserAction).not.toHaveBeenCalled();
  finishPersistence({ id: LOG });
  const response = await pendingResponse;
  expect(start).toHaveBeenCalledTimes(1);
  expect((start as jest.Mock).mock.calls[0][0]).toBe(runAssistantWorkflow);
  expect((start as jest.Mock).mock.calls[0][1][1]).toBe(message);
  expect((start as jest.Mock).mock.calls[0][1][13]).toMatchObject({ userMessageLogId: (insertUserActionLog as jest.Mock).mock.lastCall![0].actionId ?? LOG });
  expect(resetRequirementOnUserAction).not.toHaveBeenCalled();
  expect(supabaseAdmin.from).not.toHaveBeenCalledWith('requirement_status');
  expect(await response.text()).toContain('event: completed');
});

it('keeps a failed run neutral without an authenticated user, even with a supplied body user_id', async () => {
  (start as jest.Mock).mockResolvedValue({ runId: 'run', status: Promise.resolve('failed') });
  const response = await POST(request(payload));
  const sse = await response.text();
  expect(sse).toContain('event: unconfirmed');
  expect(sse).not.toMatch(/ASSISTANT_WORKFLOW_FAILED|event: (error|completed)/);
  expect(supabaseAdmin.from).not.toHaveBeenCalledWith('instance_logs');
});

it('reports an unconfirmed start without marking the persisted turn failed', async () => {
  (start as jest.Mock).mockRejectedValue(new Error('PRIVATE_PROVIDER_PAYLOAD'));
  (markRemoteInstanceError as jest.Mock).mockRejectedValue(new Error('Database unavailable'));
  const response = await POST(request(payload));
  expect(response.status).toBe(503);
  const body = await response.json();
  expect(body.error.code).toBe('ASSISTANT_START_UNCONFIRMED');
  expect(JSON.stringify(body)).not.toContain('PRIVATE_PROVIDER_PAYLOAD');
  expect(markRemoteInstanceError).not.toHaveBeenCalled();
});

it('does not acknowledge or start work when the user message could not be persisted', async () => {
  (insertUserActionLog as jest.Mock).mockRejectedValue(new Error('Database unavailable'));
  const response = await POST(request(payload));
  expect(response.status).toBe(503);
  expect(start).not.toHaveBeenCalled();
  expect(markRemoteInstanceError).not.toHaveBeenCalled();
});

it('returns conflict without marking the original runner as failed when cron owns execution', async () => {
  (insertUserActionLog as jest.Mock).mockRejectedValue(new Error('requirement_execution_busy'));
  const response = await POST(request(payload));
  expect(response.status).toBe(409);
  expect((await response.json()).error.code).toBe('REQUIREMENT_EXECUTION_BUSY');
  expect(start).not.toHaveBeenCalled();
  expect(resetRequirementOnUserAction).not.toHaveBeenCalled();
  expect(markRemoteInstanceError).not.toHaveBeenCalled();
});

it('does not displace or redispatch a plan whose original action still owns execution', async () => {
  jest.mocked(insertUserActionLog).mockRejectedValueOnce(new Error('plan_execution_busy'));
  const response = await POST(request(payload));
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ execution_started:false, error:{ code:'PLAN_EXECUTION_BUSY' } });
  expect(start).not.toHaveBeenCalled(); expect(markRemoteInstanceError).not.toHaveBeenCalled();
});

it('rejects an archived instance before persisting or starting a new turn', async () => {
  (supabaseAdmin.from as jest.Mock).mockImplementation((table: string) => {
    const query: any = {};
    for (const name of ['select', 'eq']) query[name] = jest.fn(() => query);
    query.maybeSingle = query.single = jest.fn(async () => ({ data: table === 'sites'
      ? { user_id: USER } : { id: INSTANCE, site_id: SITE, user_id: USER, status: 'running', is_archived: true }, error: null }));
    return query;
  });
  const response = await POST(request(payload));
  expect(response.status).toBe(409);
  expect((await response.json()).error.code).toBe('INSTANCE_ARCHIVED');
  expect(insertUserActionLog).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(resetRequirementOnUserAction).not.toHaveBeenCalled();
  expect(markRemoteInstanceError).not.toHaveBeenCalled();
});

it('does not revive an archived instance when archival races user-action admission', async () => {
  (insertUserActionLog as jest.Mock).mockRejectedValue(new Error('instance_archived'));
  const response = await POST(request(payload));
  expect(response.status).toBe(409);
  expect((await response.json()).error.code).toBe('INSTANCE_ARCHIVED');
  expect(start).not.toHaveBeenCalled();
  expect(resetRequirementOnUserAction).not.toHaveBeenCalled();
  expect(markRemoteInstanceError).not.toHaveBeenCalled();
});

it('does not write a session log for invalid input or insufficient credits', async () => {
  const invalid = await POST(request({}));
  expect(invalid.status).toBe(400);
  (CreditService.requireAssistantInferenceCredits as jest.Mock).mockRejectedValue(new InsufficientCreditsError('Insufficient credits'));
  for (const request_id of [payload.request_id, 'new-ask']) {
    const denied = await POST(request({ ...payload, request_id }));
    expect(denied.status).toBe(402);
    expect((await denied.json()).code).toBe('INSUFFICIENT_CREDITS');
  }
  expect(insertUserActionLog).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(markRemoteInstanceError).not.toHaveBeenCalled();
});

it('does not treat an unavailable admission RPC as permission to start or a confirmed shortage', async () => {
  jest.mocked(CreditService.requireAssistantInferenceCredits).mockRejectedValueOnce(new Error('Unable to verify assistant inference credits'));
  expect((await POST(request(payload))).status).toBe(500);
  expect(insertUserActionLog).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
});

it.each([
  { nodeType: 'publish', publish_destinations: ['tiktok'] },
  { publish_destinations: [] },
  { nodeType: 'audience', mediaType: 'audience', audience_channels: ['email'] },
  { nodeType: 'text', output_type: 'text' },
  { nodeType: 'video', media_type: 'video', parameters: { duration: 8 } },
  { ui_contract: { version: 1, output_type: 'image' } },
  { instance_node_id: 'embedded-node', nodeType: 'generate-image' },
])('rejects unscoped node context before credits, admission or overrides: %j', async context => {
  for (const instance_id of [INSTANCE, undefined]) {
    const response = await POST(request({ ...payload, instance_id, context: JSON.stringify(context) }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatchObject({
      code: 'NODE_CONTEXT_REQUIRES_NODE',
      message: expect.stringContaining('instance_node_id'),
    });
  }
  expect(CreditService.requireAssistantInferenceCredits).not.toHaveBeenCalled();
  expect(supabaseAdmin.from).not.toHaveBeenCalled();
  expect(normalizePublishToolOverrides).not.toHaveBeenCalled();
  expect(insertUserActionLog).not.toHaveBeenCalled();
  expect(resetRequirementOnUserAction).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(markRemoteInstanceError).not.toHaveBeenCalled();
});

it.each([
  'A conversation about a publish node, not a node execution.',
  'null',
  '[]',
  '{"nodeType":',
  JSON.stringify({ output_type: 'json', parameters: { tone: 'friendly' } }),
  JSON.stringify({ records: [{ nodeType: 'publish', output_type: 'image' }], assets: ['image-1'] }),
])('preserves ordinary conversational context without node identity: %s', async context => {
  const tool_overrides = { search: { limit: 3 } };
  const response = await POST(request({ ...payload, context, tool_overrides }));
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('event: completed');
  expect((start as jest.Mock).mock.calls[0][1][9]).toBeUndefined();
  expect((start as jest.Mock).mock.calls[0][1][11]).toBe(context);
  expect((start as jest.Mock).mock.calls[0][1][12]).toEqual(tool_overrides);
  expect(normalizePublishToolOverrides).not.toHaveBeenCalled();
});

it('passes a node-specific request to durable scoped resolution without adopting embedded identity', async () => {
  const nodeId = '00000000-0000-4000-8000-000000000005';
  const context = JSON.stringify({ nodeType: 'publish', instance_node_id: 'untrusted-other-node' });
  const response = await POST(request({ ...payload, instance_node_id: nodeId, context }));
  expect(await response.text()).toContain('event: completed');
  expect(normalizePublishToolOverrides).toHaveBeenCalledWith(context, undefined);
  expect((start as jest.Mock).mock.calls[0][1][9]).toBe(nodeId);
});

it.each(['text', 'image', 'video', 'audio', 'audience'])('admits new and existing instance conversations with %s output preferences', async mediaType => {
  const context = JSON.stringify({
    mediaType, output_type: mediaType, parameters: { tone: 'friendly' },
    selected_context: { records: ['selected-record'] }, records: [{ id: 'selected-record' }],
  });
  const tool_overrides = { search: { limit: 3 } };
  for (const instance_id of [INSTANCE, undefined]) {
    jest.clearAllMocks();
    const response = await POST(request({ ...payload, instance_id, context, tool_overrides, expected_results_amount: 3 }));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('event: completed');
    const args = (start as jest.Mock).mock.calls[0][1];
    expect(args[0]).toBe(instance_id ?? firstAskInstanceId(SITE, USER, true, payload.request_id));
    expect(args[9]).toBeUndefined();
    expect(args[10]).toBe(3);
    expect(args[11]).toBe(context);
    expect(args[12]).toEqual(tool_overrides);
    expect(insertUserActionLog).toHaveBeenCalledTimes(1);
    expect(normalizePublishToolOverrides).not.toHaveBeenCalled();
    expect(markRemoteInstanceError).not.toHaveBeenCalled();
  }
});

it('preserves legacy scoped-node overrides even when context only contains output preferences', async () => {
  const nodeId = '00000000-0000-4000-8000-000000000005';
  const context = JSON.stringify({ mediaType: 'publish', output_type: 'publish' });
  const tool_overrides = { sendBulkMessages: { channel: 'email', is_test: true } };
  const normalized = { publish: { channel: 'email', is_test: true } };
  (normalizePublishToolOverrides as jest.Mock).mockReturnValueOnce(normalized);
  const response = await POST(request({ ...payload, instance_node_id: nodeId, context, tool_overrides }));
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('event: completed');
  expect(normalizePublishToolOverrides).toHaveBeenCalledWith(context, tool_overrides);
  expect((start as jest.Mock).mock.calls[0][1][9]).toBe(nodeId);
  expect((start as jest.Mock).mock.calls[0][1][12]).toEqual(normalized);
});

it('passes only the exact visible account and authenticated instance owner into a linked workflow', async () => {
  (resolveToolRequestPrincipal as jest.Mock).mockResolvedValue({ internal: false, userId: USER, siteId: null });
  (getVisibleConnector as jest.Mock).mockResolvedValue({ id: LOG, site_id: SITE });
  expect((await POST(request({ ...payload, user_id: LOG, connector_id_hint: LOG }))).status).toBe(200);
  expect(getVisibleConnector).toHaveBeenCalledWith(SITE, USER, LOG);
  expect((start as jest.Mock).mock.calls[0][1][13]).toMatchObject({ callerSource: 'interactive', connectorIdHint: LOG });
});

it.each(['not-visible', 'not-owner', 'service', 'new-instance', 'node', 'malformed'])('rejects unusable connector hint before logging or workflow start: %s', async reason => {
  (resolveToolRequestPrincipal as jest.Mock).mockResolvedValue({ internal: reason === 'service', userId: reason === 'not-owner' ? LOG : USER, siteId: null });
  (getVisibleConnector as jest.Mock).mockRejectedValue(Error('unavailable'));
  const response = await POST(request({ ...payload, instance_id: reason === 'new-instance' ? undefined : INSTANCE,
    instance_node_id: reason === 'node' ? LOG : undefined, connector_id_hint: reason === 'malformed' ? 'supabase' : LOG }));
  expect(response.status).toBeGreaterThanOrEqual(400);
  expect(start).not.toHaveBeenCalled(); expect(insertUserActionLog).not.toHaveBeenCalled();
});


it('never starts an unscoped turn at the scoped-only entry point', async () => {
  const req = new NextRequest('https://example.test/api/robots/instance/assistant/connector/', {
    method: 'POST', body: JSON.stringify(payload),
  });
  expect((await scopedAssistant(req)).status).toBe(400);
  expect(start).not.toHaveBeenCalled();
});


it.each([403,404,503])('denies an unhinted existing instance before trusted logging when row access returns %s', async status => {
  (resolveToolRequestPrincipal as jest.Mock).mockResolvedValue({internal:false,userSession:true,userId:USER,siteId:null});
  (assistantInstanceAccess as jest.Mock).mockResolvedValue(status);
  expect(await POST(request(payload))).toHaveProperty('status', status);
  expect(start).not.toHaveBeenCalled(); expect(insertUserActionLog).not.toHaveBeenCalled();
});

// A caller may deliberately omit all screen fields; only the persisted type counts.
it.each([409,404,503] as const)('rejects a denied user-scoped node (%s) before even normalizing a prompt or checking credits', async status => {
  (resolveToolRequestPrincipal as jest.Mock).mockResolvedValue({internal:false,userSession:true,userId:USER,siteId:null});
  (assistantInstanceAccess as jest.Mock).mockResolvedValue(status);
  const result=await POST(request({...payload,instance_node_id:LOG,context:JSON.stringify({nodeType:'prompt'})}));
  expect(result.status).toBe(status);expect((await result.json()).execution_started).toBe(false);
  expect(assistantInstanceAccess).toHaveBeenCalledWith(expect.anything(),expect.anything(),expect.objectContaining({id:INSTANCE,site_id:SITE}),LOG);
  expect(CreditService.requireAssistantInferenceCredits).not.toHaveBeenCalled();expect(normalizePublishToolOverrides).not.toHaveBeenCalled();
  expect(insertUserActionLog).not.toHaveBeenCalled();expect(start).not.toHaveBeenCalled();
});
