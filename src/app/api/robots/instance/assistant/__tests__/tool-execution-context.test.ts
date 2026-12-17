import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import ts from 'typescript';
import { loadRuntimeModule } from '@/lib/custom-automation/test-helpers/load-runtime-module';
import * as contextModule from '@/lib/services/tool-execution-context';
import { SILENT_CONTINUE_PROMPT } from '@/lib/services/robot-instance/assistant-respawn-policy';
import { RecoveryError } from '@/lib/services/robot-instance/assistant-recovery-schema';
import { OpenRouterBillingError, RequirementCreditsExhaustedError } from '@/lib/services/billing/openrouter-usage-billing';
import { attachAssistantStepResult } from '../requirement-host';
import { createAssistantStepResult } from '../step-result';
import { orphanToolPolicy } from '../orphan-step-host';
import { turn, siteId, instanceId, nodeId } from './assistant-turn-fixture';
jest.mock('@vercel/sandbox', () => ({ Sandbox: {} }));

const utilsPath = 'src/app/api/robots/instance/assistant/assistant-tools.ts';

// Execute the actual catalog and router with fail-closed I/O. All unrelated
// catalog factories are inert, so this never imports provider clients or .env.
function catalog(loadScreenAccess = async (_scope: unknown) => ({ isAdmin: true, blockedScreens: [] }),
  overrides: Record<string, unknown> = {}) {
  const dependencies: Record<string, unknown> = {};
  const source = ts.createSourceFile(utilsPath, readFileSync(path.resolve(utilsPath), 'utf8'), ts.ScriptTarget.Latest, true);
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue;
    const specifier = (statement.moduleSpecifier as ts.StringLiteral).text;
    const bindings = statement.importClause?.namedBindings;
    const exports: Record<string, unknown> = {};
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        if (element.isTypeOnly) continue;
        const name = (element.propertyName ?? element.name).text;
        exports[name] = () => ({ name, description: name, parameters: { type: 'object', properties: {} }, execute: jest.fn() });
      }
    }
    dependencies[specifier] = exports;
  }
  dependencies['@/lib/services/tool-execution-context'] = contextModule;
  // Catalog fragment factory, not a single tool; domain behavior has its own suite.
  dependencies['@/lib/procurement/tools'] = { createProcurementTools: () => [] };
  dependencies['@/lib/hr/tools'] = { createHrTools: () => [], hrAdminAssistantEnabled: () => false };
  dependencies['@/app/api/agents/tools/requirement_status/assistantProtocol'] = loadRuntimeModule(
    'src/app/api/agents/tools/requirement_status/assistantProtocol.ts', {
      '@/lib/tools/requirement-status-core': {
        createRequirementStatusCore: async () => { throw new Error('Unexpected status persistence'); },
        listRequirementStatusCore: async (args: unknown) => ({ success: true, query: args }),
      },
    });
  dependencies['./command-plan-guard'] = { assertStandaloneCommandPlan: async () => undefined };
  dependencies['@/lib/services/composio-service'] = { getComposioApiKeyForSite: async () => undefined };
  dependencies['@/lib/services/harness-diagnostics/tools'] = {
    refreshHarnessToolManifest: (tools: unknown) => tools,
    createHarnessDiagnosticTools: () => [],
  };
  dependencies['@/app/api/agents/tools/router/assistantProtocol'] = loadRuntimeModule(
    'src/app/api/agents/tools/router/assistantProtocol.ts', {
      '@/lib/tools/screen-relevance': jest.requireActual('@/lib/tools/screen-relevance'),
      '@/lib/tools/public-input-schema': jest.requireActual('@/lib/tools/public-input-schema'),
      '@/lib/tools/schema-guidance': jest.requireActual('@/lib/tools/schema-guidance'),
      '@/lib/tools/argument-contract': jest.requireActual('@/lib/tools/argument-contract'),
      './search-context': jest.requireActual('@/app/api/agents/tools/router/search-context'),
      '@/lib/connectors/tool-resolver': jest.requireActual('@/lib/connectors/tool-resolver'),
      './tool-categories': loadRuntimeModule('src/app/api/agents/tools/router/tool-categories.ts', {}),
      './tool-routing-policy': loadRuntimeModule('src/app/api/agents/tools/router/tool-routing-policy.ts', {}),
      '@/lib/services/embeddings-service': {},
      '../catalog_commerce/batch-admin-tool': { bindCatalogBatchActor: (tool: unknown) => tool },
      // Provenance is not authority. This suite isolates private context wiring;
      // the real screen policy is tested separately with denied/allowed actors.
      './screen-access': {
        loadToolScreenAccess: loadScreenAccess,
        canUseToolScreen: () => true, assertToolScopeArgs: () => {}, guardToolScreen: (tool: unknown) => tool,
      },
    });
  return loadRuntimeModule<typeof import('../utils')>(utilsPath, { ...dependencies, ...overrides });
}

describe('assistant private execution context wiring', () => {
  it.each([
    ['gear', '+15555550100', true, true], ['gear', 'member@example.test', true, false],
    [undefined, undefined, false, false],
  ] as const)('selects the speech policy at the host for %s / %s', (agent, address, multilingualText, forceWhatsAppCompatible) => {
    const generateAudioTool = jest.fn(() => ({ name: 'generate_audio' }));
    catalog(undefined, { '@/app/api/agents/tools/generateAudio/assistantProtocol': { generateAudioTool } })
      .getAssistantToolDefinitions(siteId, undefined, instanceId, [], agent, address);
    expect(generateAudioTool).toHaveBeenCalledWith(siteId, instanceId, { multilingualText, forceWhatsAppCompatible });
  });
  it('routes native scheduling create with the host action and bound site', async () => {
    const userId = randomUUID();
    const source = { siteId, userId, instanceId, actionId: randomUUID() };
    const native = jest.requireActual<typeof import('@/app/api/agents/tools/scheduling/assistantProtocol')>(
      '@/app/api/agents/tools/scheduling/assistantProtocol');
    const tools = catalog(undefined, { '@/app/api/agents/tools/scheduling/assistantProtocol': native })
      .getAssistantTools(siteId, userId, instanceId, [], undefined, undefined, undefined, undefined, undefined,
        undefined, source);
    const router = tools.find(t => t.name === 'tools')!;
    const original = process.env.SERVICE_API_KEY;
    process.env.SERVICE_API_KEY = randomBytes(24).toString('hex');
    const fetch = jest.spyOn(global, 'fetch').mockImplementation(async () => Response.json({ success: true }));
    try {
      await router.execute({ action: 'call', name: 'scheduling', args: JSON.stringify({ action: 'schedule',
        context_id: randomUUID(), start_datetime: '2099-01-02T15:00:00Z', duration: 30, timezone: 'UTC', title: 'Visit' }) });
      expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/\/scheduling\/schedule$/), expect.objectContaining({
        headers: expect.objectContaining({ 'x-native-scheduling-turn': expect.any(String) }),
      }));
      expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).site_id).toBe(siteId);
    } finally {
      fetch.mockRestore();
      if (original === undefined) delete process.env.SERVICE_API_KEY; else process.env.SERVICE_API_KEY = original;
    }
  });

  it('registers video analysis beside transcription with host scope in every UI output mode', async () => {
    const execute = jest.fn(async () => ({ description: 'Offline video description' }));
    const analyzeVideoTool = jest.fn(() => ({ name: 'analyze_video', description: 'Analyze video',
      parameters: { type: 'object', properties: {} }, execute }));
    const audioToTextTool = () => ({ name: 'audio_to_text', description: 'Transcribe audio',
      parameters: { type: 'object', properties: {} }, execute: jest.fn() });
    const tools = catalog(undefined, {
      '@/app/api/agents/tools/analyzeVideo/assistantProtocol': { analyzeVideoTool },
      '@/app/api/agents/tools/audioToText/assistantProtocol': { audioToTextTool },
    });
    for (const output of [undefined, 'text', 'image', 'audio', 'video'] as const) {
      const definitions = tools.getAssistantToolDefinitions(siteId, undefined, instanceId, [],
        undefined, undefined, undefined, output);
      const names = definitions.map(tool => tool.name);
      expect(names.filter(name => name === 'analyze_video')).toHaveLength(1);
      expect(names.indexOf('analyze_video')).toBe(names.indexOf('audio_to_text') + 1);
    }
    expect(analyzeVideoTool).toHaveBeenCalledWith(siteId, instanceId);
    const routed = await tools.getInstanceAssistantTools(siteId, undefined, instanceId);
    const router = routed.find(tool => tool.name === 'tools')!;
    expect(await router.execute({ action: 'list', category: 'media' })).toMatchObject({
      tools: expect.arrayContaining([expect.objectContaining({ name: 'analyze_video', category: 'media' })]),
    });
    expect(await router.execute({ action: 'describe', name: 'analyze_video' })).toMatchObject({ success: true });
    expect(await router.execute({ action: 'call', name: 'analyze_video', args: '{}' })).toMatchObject({ success: true });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('preserves the public utils tool-factory exports without a runtime back edge', () => {
    const tools = catalog();
    const compatibility = loadRuntimeModule<typeof import('../utils')>(
      'src/app/api/robots/instance/assistant/utils.ts', {
        './assistant-tools': tools,
        '@/lib/database/supabase-client': {}, '@/lib/helpers/agent-finder': {},
        '@/lib/services/agent-memory-tools-service': {}, '@/lib/timezone': {},
        '@/lib/agentbase/services/agent/BackgroundServices/BackgroundBuilder': {},
        '@/lib/agentbase/services/agent/BackgroundServices/DataFetcher': {},
      });
    expect(compatibility.getAssistantToolDefinitions).toBe(tools.getAssistantToolDefinitions);
    expect(compatibility.getAssistantTools).toBe(tools.getAssistantTools);
    expect(compatibility.getInstanceAssistantTools).toBe(tools.getInstanceAssistantTools);
  });

  it('passes the host-owned site and user into router authorization, separately from model arguments', async () => {
    const userId = randomUUID();
    const loadAccess = jest.fn(async (_scope: unknown) => ({ isAdmin: true, blockedScreens: [] }));
    const tools = catalog(loadAccess).getAssistantTools(siteId, userId, instanceId);
    await tools.find(tool => tool.name === 'tools')!.execute({ action: 'list', user_id: randomUUID() });
    expect(loadAccess).toHaveBeenCalledWith({ siteId, userId });
  });

  it('routes native bulk leads only with an interactive host-owned action', async () => {
    const userId = randomUUID();
    const source = { siteId, userId, instanceId, actionId: randomUUID() };
    const execute = jest.fn(async () => ({ success: true, affected_count: 0 }));
    const leadBulkOperationsTool = jest.fn(() => ({
      name: 'leads_bulk_operations', description: 'Bulk lead operations', parameters: { type: 'object', properties: {} }, execute,
    }));
    const factory = catalog(undefined, {
      '@/app/api/agents/tools/leads_bulk_operations/assistantProtocol': { leadBulkOperationsTool },
    });
    const getRouter = async (host: 'assistant' | 'workflow', commandSource?: typeof source, userSession?: true) => {
      const tools = await factory.getInstanceAssistantTools(siteId, userId, instanceId, [], undefined,
        undefined, undefined, undefined, undefined, undefined, commandSource, undefined, host, undefined, undefined, undefined, userSession);
      return tools.find(tool => tool.name === 'tools')!;
    };
    const describe = { action: 'describe', name: 'leads_bulk_operations' };
    for (const [host, binding, userSession] of [['workflow', source, true], ['assistant', undefined, true],
      ['assistant', { ...source, userId: randomUUID() }, true], ['assistant', source, undefined]] as const) {
      await expect((await getRouter(host, binding, userSession)).execute(describe)).resolves.toMatchObject({ success: false });
    }
    const router = await getRouter('assistant', source, true);
    await expect(router.execute({ action: 'list', category: 'crm' })).resolves.toMatchObject({
      tools: expect.arrayContaining([expect.objectContaining({ name: describe.name, category: 'crm' })]),
    });
    await expect(router.execute(describe)).resolves.toMatchObject({ success: true });
    await expect(router.execute({ action: 'call', name: describe.name, args: '{"action":"assign_to_me"}' }))
      .resolves.toMatchObject({ success: true, result: { affected_count: 0 } });
    expect(leadBulkOperationsTool).toHaveBeenCalledTimes(1);
    expect(leadBulkOperationsTool).toHaveBeenCalledWith(source);
    expect(execute).toHaveBeenCalledWith({ action: 'assign_to_me' });
  });

  it('binds orphan effect gates to the native factories before routing, never to a replacement webSearch', async () => {
    const gate = jest.fn(async () => {}), host = orphanToolPolicy(async () => {}, gate);
    const injected = {name:'webSearch', execute:jest.fn()};
    const factory = (name: string) => (...params: any[]) => ({ name, description:'', parameters:{}, execute:async (args: any) => {
      await params.at(-1)(args);
      return name === 'record' ? {success:true,data:{id:randomUUID()}} : {success:true,result:'Search',results:[]};
    } });
    const tools = await catalog(undefined, {
      '@/app/api/agents/tools/webSearch/assistantProtocol':{webSearchTool:factory('webSearch')},
      '@/app/api/agents/tools/record/assistantProtocol':{recordTool:factory('record')},
      '@/app/api/agents/tools/router/screen-access':{guardToolScreen:(t:unknown) => t},
    }).getInstanceAssistantTools(siteId,randomUUID(),instanceId,[injected],undefined,undefined,undefined,undefined,undefined,undefined,undefined,host.decorate);
    for (const [name,args] of [['webSearch',{query:'Topic'}],['tools',{action:'call',name:'record',args:'{"action":"create","title":"Fixed"}'}]] as const) {
      const id = randomUUID();
      const reply = await host.boundary.executeTool({name,args,id}, () => tools.find(t => t.name === name)!.execute(args));
      expect(reply.success).toBe(true);
    }
    expect(gate).toHaveBeenCalledTimes(2); expect(injected.execute).not.toHaveBeenCalled();
  });

  it('discovers record actions only on the canonical actor-bound instance tool', async () => {
    const userId = randomUUID();
    // Use the native schema; replace persistence only. No providers or credentials.
    const native = loadRuntimeModule<typeof import('@/app/api/agents/tools/record/assistantProtocol')>(
      'src/app/api/agents/tools/record/assistantProtocol.ts', {
        './create/core': {}, './get/core': {}, './update/core': {}, './delete/core': {}, './diagram/core': {},
        './read-input': jest.requireActual('@/app/api/agents/tools/record/read-input'),
        './write-input': jest.requireActual('@/app/api/agents/tools/record/write-input'),
      });
    const recordTool = jest.fn(native.recordTool);
    const guardToolScreen = jest.fn((t: any) => t);
    const injected = { name: 'record', description: 'custom replacement', execute: jest.fn() };
    const tools = await catalog(undefined, {
      '@/app/api/agents/tools/record/assistantProtocol': { recordTool },
      '@/app/api/agents/tools/router/screen-access': { guardToolScreen },
    }).getInstanceAssistantTools(siteId, userId, instanceId, [injected]);
    const actions = ['bulk_create', 'bulk_update', 'bulk_delete', 'list_nodes', 'update_node'];
    const router = tools.find(tool => tool.name === 'tools')!;
    const { tools: entries } = await router.execute({ action: 'list' });
    expect(entries.filter((tool: {name: string}) => tool.name === 'record')).toEqual([
      expect.objectContaining({ name: 'record', category: 'content' }),
    ]);
    const described = await router.execute({ action: 'describe', name: 'record' });
    expect(described.parameters.properties.action.enum).toEqual(expect.arrayContaining(['list', 'search', ...actions]));
    expect(described.parameters.properties).toHaveProperty('category_name');
    for (const action of actions) {
      expect(tools.some(tool => tool.name === action)).toBe(false);
      expect(await router.execute({ action: 'call', name: action })).toMatchObject({ success: false });
    }
    expect(recordTool).toHaveBeenCalledWith(siteId, userId);
    expect(guardToolScreen).toHaveBeenCalledWith(expect.objectContaining({ name: 'record' }), { siteId, userId });
    expect(injected.execute).not.toHaveBeenCalled();
  });

  it('admits native HR only for an enabled, bound interactive session, never a custom replacement', async () => {
    const userId = randomUUID(), source = { siteId, userId, instanceId, actionId: randomUUID() };
    const tool = { name: 'hr_employees', description: 'HR employees', parameters: { type: 'object', properties: {} }, execute: jest.fn() };
    const createHrTools = jest.fn(() => [tool]);
    const hrAdminAssistantEnabled = jest.fn(() => false);
    const factory = catalog(undefined, { '@/lib/hr/tools': { createHrTools, hrAdminAssistantEnabled } });
    const described = async (host: 'assistant' | 'workflow', binding = source, session?: true, agent?: string, freshHrSession?: true) => {
      const tools = await factory.getInstanceAssistantTools(siteId, userId, instanceId, [tool], agent, undefined, undefined, undefined,
        undefined, undefined, binding, undefined, host, undefined, undefined, undefined, session, undefined, undefined, freshHrSession);
      return tools.find(t => t.name === 'tools')!.execute({ action: 'describe', name: tool.name });
    };
    expect((await described('assistant', source, true, undefined, true)).success).toBe(false);
    hrAdminAssistantEnabled.mockReturnValue(true);
    for (const args of [['assistant', source, true, 'gear', true], ['workflow', source, true, undefined, true], ['assistant', source, undefined, undefined, true],
      ['assistant', { ...source, userId: randomUUID() }, true, undefined, true], ['assistant', source, true, undefined, undefined]] as const) {
      expect((await described(args[0], args[1], args[2], args[3], args[4])).success).toBe(false);
    }
    expect(await described('assistant', source, true, undefined, true)).toMatchObject({ success: true, category: 'hr' });
    expect(createHrTools.mock.calls).toEqual([[source]]);
  });

  it('blocks competing interactive requirement execution while preserving reads and standalone plans', async () => {
    const utils = catalog(), userId = randomUUID(), actionId = randomUUID();
    const execute = jest.fn(async () => ({ success: true }));
    const names = ['update_repo', 'requirement_backlog', 'requirement_status', 'instance_plan'];
    const custom = names.map(name => ({ name, description: name, parameters: {}, execute }));
    const tools = utils.getAssistantToolDefinitions(siteId, userId, instanceId, custom,
      undefined, undefined, undefined, undefined, undefined, undefined, { siteId, userId, instanceId, actionId });
    const tool = (name: string) => tools.find(tool => tool.name === name)!;
    for (const [name, args] of [
      ['update_repo', { action: 'execute' }], ['requirement_backlog', { action: 'upsert' }],
      ['requirement_status', { action: 'create' }], ['instance_plan', { action: 'create', requirement_id: randomUUID() }],
    ] as const) {
      await expect(tool(name).execute(args)).rejects.toThrow('sole owner');
    }
    expect(execute).not.toHaveBeenCalled();
    await tool('requirement_backlog').execute({ action: 'list' });
    await tool('requirement_status').execute({ action: 'list' });
    await tool('instance_plan').execute({ action: 'create', title: 'Unrelated standalone plan' });
    expect(execute).toHaveBeenCalledTimes(3);
    const nonInteractive = utils.getAssistantToolDefinitions(siteId, userId, instanceId, custom);
    await nonInteractive.find(tool => tool.name === 'update_repo')!.execute({ action: 'execute' });
    expect(execute).toHaveBeenCalledTimes(4);
  });

  it('assembles read-only requirement status help and defaults for the actual conversation catalog', async () => {
    const utils = catalog(), userId = randomUUID(), actionId = randomUUID(), requirementId = randomUUID();
    const tools = utils.getAssistantToolDefinitions(siteId, userId, instanceId, [], undefined,
      undefined, requirementId, undefined, undefined, undefined, { siteId, userId, instanceId, actionId });
    const status = tools.find(tool => tool.name === 'requirement_status')!;
    expect(status.description).not.toContain('MUST add a status');
    expect(status.parameters.properties.action.enum).toEqual(['list']);
    expect(status.parameters.properties).not.toHaveProperty('stage');
    await expect(status.execute({ requirement_id: requirementId })).resolves.toMatchObject({
      success: true, query: { requirement_id: requirementId, instance_id: undefined },
    });
    await expect(status.execute({ action: 'create', requirement_id: requirementId, stage: 'queued' })).rejects.toThrow('sole owner');
  });
  it('decorates before routing and never exposes context in schemas, args, or results', async () => {
    const utils = catalog();
    const privateContext = contextModule.buildToolExecutionContext({ site_id: siteId, intent: 'Private campaign purpose',
      source: { instance_id: instanceId, node_id: nodeId } })!;
    const execute = jest.fn(async (_args: unknown, _context?: contextModule.ToolExecutionContext) => ({ success: true }));
    const probe = { name: 'publish', description: 'Probe', parameters: { type: 'object', properties: {} }, execute };
    const original = probe.execute;
    const tools = await utils.getInstanceAssistantTools(siteId, undefined, instanceId, [probe],
      undefined, undefined, undefined, undefined, undefined, privateContext);
    const router = tools.find(tool => tool.name === 'tools')!;
    const args = { text: 'Public greeting' };
    const description = await router.execute({ action: 'describe', name: 'publish' });
    const result = await router.execute({ action: 'call', name: 'publish', args: JSON.stringify(args) });
    expect(result).toMatchObject({ success: true });
    expect(execute).toHaveBeenCalledWith(args, privateContext);
    expect(probe.execute).toBe(original);
    for (const value of [tools, description, result, execute.mock.calls[0][0]]) {
      expect(JSON.stringify(value)).not.toContain(privateContext.intent);
      expect(JSON.stringify(value)).not.toContain('tool_execution_context');
    }
  });

  it('keeps old callers unchanged and isolates context objects between executions', async () => {
    const utils = catalog();
    const execute = jest.fn(async (_args: unknown, privateContext?: contextModule.ToolExecutionContext) => {
      if (privateContext) privateContext.source.tool = 'mutated';
      return { success: true };
    });
    const probe = { name: 'probe', description: 'Probe', parameters: {}, execute };
    const legacy = utils.getAssistantToolDefinitions(siteId, undefined, instanceId, [probe]);
    await legacy.find(tool => tool.name === 'probe')!.execute({});
    expect(execute).toHaveBeenLastCalledWith({});
    const privateContext = contextModule.buildToolExecutionContext({ site_id: siteId, source: {} })!;
    const tools = utils.getAssistantTools(siteId, undefined, instanceId, [probe],
      undefined, undefined, undefined, undefined, undefined, privateContext);
    const router = tools.find(tool => tool.name === 'tools')!;
    await router.execute({ action: 'call', name: 'probe', args: '{}' });
    await router.execute({ action: 'call', name: 'probe', args: '{}' });
    expect(execute.mock.calls[1][1]).not.toBe(execute.mock.calls[2][1]);
    expect(privateContext.source).toEqual({});
  });

  it('keeps the durable wrapper non-replaying while forwarding to the shared core', async () => {
    const processTurn = jest.fn(async (..._args: any[]) => ({ isDone: false, messages: [] }));
    const { processAssistantTurn } = loadRuntimeModule<typeof import('../assistant-turn')>(
      'src/app/api/robots/instance/assistant/assistant-turn.ts', {
        './assistant-turn-core': { processAssistantTurn: processTurn },
        '@/lib/services/robot-instance/assistant-recovery': { releaseFailedAssistantTurn: jest.fn() },
        '@/lib/services/robot-instance/assistant-recovery-schema': { RecoveryError },
        './assistant-turn-retry': { settledTurnRetry: () => undefined },
        './requirement-host': { readRequirementAssistantHost: () => undefined },
      });
    const context = {} as Parameters<typeof processAssistantTurn>[0];
    const messages: Parameters<typeof processAssistantTurn>[1] = [];
    expect(processAssistantTurn.maxRetries).toBe(0);
    await expect(processAssistantTurn(context, messages)).resolves.toEqual({ isDone: false, messages: [] });
    expect(processTurn).toHaveBeenCalledTimes(1);
    expect(processTurn).toHaveBeenCalledWith(context, messages);
  });

  it.each(['completed', 'failed', 'paused', 'needs_input'] as const)('fences every later tool in the same batch after %s is captured', async status => {
    const h = turn();
    h.context.instanceNodeId = undefined;
    const capture = createAssistantStepResult();
    attachAssistantStepResult(h.context, capture.getResult);
    const execute = jest.fn(async () => ({ success: true }));
    h.getTools.mockResolvedValue([capture.tool, { name: 'tools', execute }, { name: 'sandbox_execute', execute }]);
    h.executor.mockImplementation(async (_messages, _instance, options) => {
      const resultTool = options.custom_tools.find((tool: any) => tool.name === 'plan_result');
      await resultTool.execute(status === 'needs_input' ? { status, question: 'Which account?' } : { status, summary: 'Actual result.' });
      for (const tool of options.custom_tools) {
        expect(await tool.execute({ action: 'call', name: 'sendEmail', args: '{}' })).toMatchObject({
          success: false, executed: false, error: { code: 'STEP_RESULT_ALREADY_REPORTED', effectStarted: false },
        });
      }
      return { messages: [] };
    });
    await h.run(h.context, []);
    expect(execute).not.toHaveBeenCalled();
    expect(capture.getResult()?.status).toBe(status);
  });

  it('uses initial request and selected instance/node IDs, not prompt/history/overrides', async () => {
    const { getTools, run, context } = turn();
    const secret = randomBytes(24).toString('hex');
    context.initialMessage += ` password=${secret}`;
    await run(context, [{ role: 'assistant', content: 'DO NOT COPY HISTORY' }]);
    const privateContext = getTools.mock.calls[0][9];
    expect(privateContext).toMatchObject({ site_id: siteId, intent: expect.stringContaining('Call to confirm'),
      source: { instance_id: instanceId, node_id: nodeId } });
    for (const forbidden of [secret, context.systemPrompt, context.toolOverrides.private, 'DO NOT COPY HISTORY']) {
      expect(JSON.stringify(privateContext)).not.toContain(forbidden);
    }
  });

  it('carries a credit rejection as data across the durable turn boundary', async () => {
    const { run, context } = turn(true);
    const messages = [{ role: 'user', content: 'Continue' }];
    await expect(run(context, messages)).resolves.toMatchObject({ creditExhausted: true, isDone: false, messages });
  });

  it.each([new RequirementCreditsExhaustedError(0.4), new OpenRouterBillingError()])(
    'preserves terminal reservation/settlement identity rather than emitting an ambiguous flag: %s', async error => {
      const { run, context } = turn(false, error);
      await expect(run(context, [])).rejects.toBe(error);
    });

  it('passes the persisted user-action identity separately from model provenance and request text', async () => {
    const { getTools, run, context } = turn();
    const actionId = randomUUID(), userId = randomUUID();
    context.instanceNodeId = undefined;
    context.executionOptions.user_id = userId;
    context.callerSource = 'interactive';
    context.recoveryScope = { siteId, instanceId, userId, userMessageLogId: actionId };
    await run(context, []);
    expect(getTools.mock.calls[0][10]).toEqual({ siteId, instanceId, userId, actionId });
    expect(getTools.mock.calls[0][15]).toBe(createHash('sha256').update(context.initialMessage).digest('hex'));
    expect(getTools.mock.calls[0][3].map((tool: any) => tool.name)).toEqual(expect.arrayContaining([
      'list_files', 'read_files', 'search', 'apply_patch', 'exec',
    ]));
    expect(getTools.mock.calls[0][9]).not.toHaveProperty('actionId');
    delete context.recoveryScope;
    await run(context, []);
    expect(getTools.mock.calls[1][10]).toBeUndefined();
    expect(getTools.mock.calls[1][3]).toEqual([]);
  });

  it('routes chat activation through the real command service using this exact unscoped user message', async () => {
    const { getTools, run, context, executor } = turn();
    const userId = randomUUID(), actionId = randomUUID(), requirementId = randomUUID();
    const action = { id: actionId, instance_id: instanceId, site_id: siteId, user_id: userId,
      log_type: 'user_action', trusted_user_action: true, details: { status: 'running', prompt_source: 'assistant_route' } };
    const requirement = { id: requirementId, site_id: siteId, status: 'blocked', metadata: { runner_instance_id: instanceId } };
    const rpc = jest.fn(async (name: string, args: any) => {
      expect(name).toBe('submit_requirement_command');
      expect(args).toEqual({ p_requirement_id: requirementId, p_site_id: action.site_id, p_user_id: action.user_id,
        p_instance_id: action.instance_id, p_action_id: action.id, p_patch: { status: 'in-progress', completion_status: 'pending' } });
      return { data: { state: 'queued', requirement, authorization_action_id: action.id, runner_instance_id: instanceId }, error: null };
    });
    const from = jest.fn((table: string) => {
      if (!['requirements', 'remote_instances'].includes(table)) throw new Error('Unexpected latest-log lookup');
      const query: any = { maybeSingle: async () => ({ data: table === 'requirements' ? requirement : { id: instanceId, is_archived: false } }) };
      query.select = query.eq = () => query;
      return query;
    });
    const commandService = loadRuntimeModule('src/lib/services/requirement-command.ts', {
      zod: jest.requireActual('zod'), '@/lib/database/supabase-client': { supabaseAdmin: { rpc } },
      './requirement-command-diagnostics': { inspectRequirementCommands: async () => ({
        [requirementId]: { state: 'queued', reason: 'action_unfinished', retryable: true, checked_at: new Date().toISOString() },
      }) },
    });
    const activation = loadRuntimeModule('src/app/api/agents/tools/activate_coding_agents/assistantProtocol.ts', {
      '@/lib/database/supabase-client': { supabaseAdmin: { from } },
      '@/lib/services/requirement-command': commandService,
      '@/lib/services/apps-platform/migration-lifecycle': { listMigrationLifecycle: async () => [] },
    });
    const utils = catalog(undefined, { '@/app/api/agents/tools/activate_coding_agents/assistantProtocol': activation });
    getTools.mockImplementation((...args) => (utils.getInstanceAssistantTools as (...values: any[]) => Promise<any[]>)(...args));
    context.instanceNodeId = undefined;
    context.executionOptions.user_id = userId;
    context.recoveryScope = { siteId, instanceId, userId, userMessageLogId: actionId };
    executor.mockImplementation(async (_messages, _instance, options) => {
      const router = options.custom_tools.find((tool: any) => tool.name === 'tools');
      expect(await router.execute({ action: 'describe', name: 'activate_coding_agents' })).toMatchObject({ success: true });
      expect(await router.execute({ action: 'call', name: 'activate_coding_agents', args: JSON.stringify({
        requirement_id: requirementId, action_id: randomUUID(), thought_process: 'Retry the existing work',
      }) })).toMatchObject({ success: true, result: { success: true, execution_started: false,
        activated_plans: 0, command: { state: 'queued', authorization_action_id: actionId } } });
      return { messages: [] };
    });
    await run(context, []);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(action.details).not.toHaveProperty('requirement_id');
  });

  it('recovery skips sentinels and uses the most recent real user text, including multipart', async () => {
    const { getTools, run, context } = turn();
    context.initialMessage = SILENT_CONTINUE_PROMPT;
    await run(context, [
      { role: 'user', content: 'Old request' },
      { role: 'user', content: [{ type: 'text', text: 'Confirm Monday at five' },
        { type: 'image_url', image_url: { url: 'https://example.invalid/private.png' } }] },
      { role: 'tool', content: 'Wrong intent' },
      { role: 'user', content: [{ type: 'text', text: '[Reference Context from linked node parent_reference]:\nNot a user request' }] },
      { role: 'user', content: SILENT_CONTINUE_PROMPT },
    ]);
    expect(getTools.mock.calls[0][9].intent).toBe('Confirm Monday at five');
    await run(context, [{ role: 'assistant', content: 'Wrong intent' },
      { role: 'user', content: '[Reference Context from linked node parent_reference]:\nNot a user request' },
      { role: 'user', content: SILENT_CONTINUE_PROMPT }]);
    expect(getTools.mock.calls[1][9].intent).toBeUndefined();
  });
});