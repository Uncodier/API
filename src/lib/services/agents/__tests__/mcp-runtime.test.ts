import { randomUUID } from 'node:crypto';
import { configureMessageTools, executeAssignedTool } from '../mcp-runtime';
import { executeTools } from '@/lib/agentbase/agents/toolEvaluator/executor/executeTools';
import { FunctionCallStatus } from '@/lib/agentbase/agents/toolEvaluator/types';
import { agentCatalog } from '../mcp-catalog';
import { buildCustomerSupportTools } from '../../customer-support-tool-catalog';
import { activeAssignments } from '../mcp-assignments';
import { listMcpCatalog, pickerDefinitions } from '../../workflow-robot/mcp-catalog';
import { getAssistantToolDefinitions } from '@/app/api/robots/instance/assistant/assistant-tools';

const mockRead = jest.fn(), mockMember = jest.fn(), mockExecute = jest.fn(), mockAccess = jest.fn();
const mockSession = jest.fn(), mockAdmin = jest.fn(), mockRpc = jest.fn();
const mockNames = ['leads','deals','campaigns','segments','assets'];
jest.mock('@/lib/database/supabase-client', () => ({supabaseAdmin: {rpc: (...args: unknown[]) => mockRpc(...args), from: (table: string) => ({
  select() { return this; }, eq() { return this; }, abortSignal() {return this;},
  then(resolve: any) { return resolve({data: mockRead(table)}); }, maybeSingle: () => ({data: mockRead(table)}),
})}}));
jest.mock('@/lib/connectors/channel-command', () => ({
  pendingMemberActor: () => mockMember(), boundMemberActor: () => mockMember(), hasMemberSession: () => mockSession(),
}));
jest.mock('@/app/api/agents/tools/router/screen-access', () => ({
  ...jest.requireActual('@/app/api/agents/tools/router/screen-access'),
  loadToolScreenAccess: async () => ({isAdmin:mockAdmin(), blockedScreens:mockAccess()}),
}));
jest.mock('@/app/api/robots/instance/assistant/assistant-tools', () => ({
  getAssistantToolDefinitions: () => [...mockNames,'create_site_secret','tasks','record','external_skill_lookup','calendars'].map(name => ({name,
    description: 'Test definition',
    parameters: {type:'object',properties: {action: {enum: ['list','delete']}}}, execute: mockExecute})),
}));
jest.mock('@/lib/services/workflow-service', () => ({WorkflowService: {}}));
jest.mock('@/app/api/agents/tools/utils/fetch-helper', () => ({fetchApiTool: jest.fn(), getApiBaseUrl: () => 'https://example.invalid'}));

const siteId = randomUUID(), agentId = randomUUID(), userId = randomUUID(), commandId = randomUUID();
const command = () => ({agent_id: agentId, site_id: siteId, user_id: userId, tools: buildCustomerSupportTools(siteId),
  description: 'Reply.', context: 'Context.'});
const row = (tool_name: string, active = true, initial_scope = false) => ({ tool_name, active, initial_scope });
beforeEach(() => {
  jest.clearAllMocks();
  mockRead.mockReturnValue([]); mockMember.mockReturnValue(undefined); mockAccess.mockReturnValue([]);
  mockSession.mockReturnValue(false); mockAdmin.mockReturnValue(false);
  mockExecute.mockResolvedValue({success: true});
});

it('zero and failed reads remove the entire native baseline but preserve internal actions and no mandatory prompt', async () => {
  for (const read of [() => [], () => [row('checkout',false)], () => {throw Error('offline');}]) {
    mockRead.mockImplementation(read);
    const message = command();
    await configureMessageTools(message, 'support');
    expect(message.tools.map(t => t.function.name)).toEqual(['DELEGATE_CONVERSATION','QUALIFY_LEAD','CONTACT_HUMAN','IDENTIFY_LEAD','CREATE_TASK','UPDATE_TASK','GET_TASKS']);
    expect(message.description).not.toContain('skill');
    expect(message.context).not.toContain('catalog_commerce');
  }
});

it('does not extend chat grants to specialist commands until explicitly configured', async () => {
  mockRead.mockReturnValue([row('checkout',true,true),row('leads')]);
  expect(await activeAssignments({siteId,agentId},'sales')).toEqual(new Set(['leads']));
  expect(await activeAssignments({siteId,agentId},'chat')).toEqual(new Set(['checkout','leads']));
});

it('includes every Workflow name, never exposing executable definitions or duplicate channel entries', async () => {
  const workflow = listMcpCatalog(pickerDefinitions(getAssistantToolDefinitions));
  const catalog = await agentCatalog();
  const names = catalog.map(t => t.name);
  expect(names).toEqual(expect.arrayContaining(workflow.map(t => t.name)));
  expect(names).toHaveLength(new Set(names).size);
  expect(catalog.some(t => 'execute' in t || 'parameters' in t)).toBe(false);
  expect(catalog.some(t => t.name === 'external_skill_lookup')).toBe(false);
  expect(catalog.find(t => t.name === 'create_site_secret')).toMatchObject({memberOnly:true,adminOnly:true});
  expect(catalog.find(t => t.name === 'record')).toMatchObject({ownerOnly:true});
  expect(catalog.find(t => t.name === 'leads')).toMatchObject({memberOnly:true,actions:['list']});
  expect(catalog.find(t => t.name === 'apply_for_job')).toMatchObject({category:'hr',memberOnly:false,actions:['list','apply']});
});

it.each(['support','chat'] as const)('allows public job handoffs in assigned %s only and honors revocation',async host=>{
  const message = command();
  let grants = [row('apply_for_job'),row('hr_jobs')];
  mockRead.mockImplementation(table => table === 'commands' ? JSON.parse(JSON.stringify(message)) : grants);
  mockRpc.mockReturnValue({abortSignal: async () => ({data:{slug:'acme',jobs:[]}})});
  await configureMessageTools(message,host);
  expect(message.tools.map(t=>t.function.name)).toContain('apply_for_job');
  expect(message.tools.map(t=>t.function.name)).not.toContain('hr_jobs');
  const list = (extra={}) => executeAssignedTool(commandId,siteId,'apply_for_job',{action:'list',...extra});
  await expect(list({site_id:randomUUID()})).rejects.toThrow();
  await expect(list()).resolves.toMatchObject({success:true,jobs:[]});
  expect(mockRpc).toHaveBeenCalledWith('agent_job_openings',{p_site:siteId});
  grants = [];
  await expect(list()).rejects.toThrow();
  expect(mockRpc).toHaveBeenCalledTimes(1);
});

it('only offers compatible definitions, never grants a member operation to a public caller', async () => {
  mockRead.mockReturnValue([row('leads'),row('calendars'),row('tasks'),row('create_site_secret')]);
  const message = command();
  await configureMessageTools(message,'support');
  expect(message.tools.map(t => t.function.name)).toContain('calendars');
  expect(message.tools.map(t => t.function.name)).not.toContain('leads');
  expect(message.tools.map(t => t.function.name)).not.toContain('tools');
  expect(message.tools.map(t => t.function.name)).not.toContain('create_site_secret');
});

it('routes an assigned workflow tool only for a verified private admin session and rechecks before dispatch', async () => {
  mockMember.mockReturnValue(userId);
  let message = command();
  mockRead.mockImplementation(table => table === 'commands' ? message : [row('tasks'),row('record')]);
  for (const [admin,session] of [[false,true],[true,false]]) {
    mockAdmin.mockReturnValue(admin); mockSession.mockReturnValue(session);
    message = command();
    await configureMessageTools(message,'chat');
    expect(message.tools.map(t => t.function.name)).not.toContain('tools');
    expect(message.tools.map(t => t.function.name)).not.toContain('tasks');
  }
  mockAdmin.mockReturnValue(true); mockSession.mockReturnValue(true);
  message = command();
  await configureMessageTools(message,'chat');
  expect(message.tools.find(t => t.function.name === 'tools')).toMatchObject({agent_mcp_names:['tasks']});
  const call = () => executeAssignedTool(commandId,siteId,'tools',{action:'call',name:'tasks',args:'{"action":"list"}'});
  await expect(call()).resolves.toMatchObject({success:true});
  mockSession.mockReturnValue(false); await expect(call()).rejects.toThrow();
  mockSession.mockReturnValue(true); mockAdmin.mockReturnValue(false); await expect(call()).rejects.toThrow();
  expect(mockExecute).toHaveBeenCalledTimes(1);
});

it('round trips a persisted private command and denies stale, cross-site and unapproved actions', async () => {
  const message = command();
  mockMember.mockReturnValue(userId);
  let grants = [row('leads')];
  mockRead.mockImplementation(table => table === 'commands' ? JSON.parse(JSON.stringify(message)) : grants);
  await configureMessageTools(message,'chat');
  expect(message.tools.filter(t => t.function.name === 'leads')).toHaveLength(1);
  const call = (args = {}) => executeAssignedTool(commandId,siteId,'leads',{action:'list',...args});
  await expect(call()).resolves.toEqual({success:true});
  await expect(call({action:'delete'})).rejects.toThrow();
  await expect(call({site_id: randomUUID()})).rejects.toThrow();
  mockAccess.mockReturnValue(['leads']); await expect(call()).rejects.toThrow();
  mockAccess.mockReturnValue([]);
  grants = [row('leads',false)]; await expect(call()).rejects.toThrow();
  grants = [row('leads')]; mockMember.mockReturnValue(undefined); await expect(call()).rejects.toThrow();
  expect(mockExecute).toHaveBeenCalledTimes(1);
});

it('bounds discovery to the original approved subset intersected with live grants', async () => {
  const message = command();
  mockMember.mockReturnValue(userId);
  let grants = mockNames.map(name => row(name));
  mockRead.mockImplementation(table => table === 'commands' ? message : grants);
  await configureMessageTools(message,'chat');
  expect(message.tools.map(t => t.function.name)).toContain('tools');
  expect(message.tools.map(t => t.function.name)).not.toContain('leads');
  grants = [row('leads')];
  const call = (args: Record<string,unknown>) => executeAssignedTool(commandId,siteId,'tools',args);
  await expect(call({action:'list'})).resolves.toMatchObject({success:true,count:1,tools:[{name:'leads'}]});
  await expect(call({action:'describe',name:'deals'})).rejects.toThrow();
  await expect(call({action:'call',name:'leads',args:'{"action":"list"}'})).resolves.toMatchObject({success:true});
  expect(mockExecute).toHaveBeenCalledWith(expect.objectContaining({site_id:siteId}));
  grants = [];
  await expect(call({action:'list'})).rejects.toThrow();
});

it.each(['calendars','calendar','calendar.list','tools'])('revocation precedes every fallback for %s', async name => {
  const message = command();
  mockRead.mockReturnValue([row('calendars')]);
  await configureMessageTools(message,'support');
  mockRead.mockImplementation(table => table === 'commands' ? message : []);
  const [result] = await executeTools([{id:'call',name,arguments:'{}',type:'function',status: FunctionCallStatus.INITIALIZED}],
    {[name]:mockExecute},{command_id:commandId,site_id:siteId,messageCommand:true});
  expect(result.status).toBe('error'); expect(mockExecute).not.toHaveBeenCalled();
});