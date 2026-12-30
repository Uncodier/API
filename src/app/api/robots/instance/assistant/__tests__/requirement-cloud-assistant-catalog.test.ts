import { createHash } from 'node:crypto';
import * as turnProgress from '@/lib/services/robot-instance/plan-turn-progress';
import { withCustomerOperation } from '@/lib/services/ai/customer-routing';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';
import { loadRuntimeModule } from '@/lib/custom-automation/test-helpers/load-runtime-module';
import * as toolContext from '@/lib/services/tool-execution-context';
import * as host from '../requirement-host';
import * as orphanHost from '../orphan-step-host';
import { revisionTools } from '@/lib/canvas/assistant/revision-access';

const descriptor = (name: string) => ({ name, description: name, parameters: { type: 'object', properties: {} },
  execute: jest.fn(async () => ({ success: true })) });

/** Real catalog and router; every I/O dependency is explicitly inert and the loader rejects unmocked imports. */
function catalog(env:Record<string,string>, verify: (params: Record<string, unknown>) => Promise<boolean>) {
  const filename = 'src/app/api/robots/instance/assistant/assistant-tools.ts';
  const dependencies: Record<string, unknown> = {};
  const source = ts.createSourceFile(filename, readFileSync(resolve(filename), 'utf8'), ts.ScriptTarget.Latest, true);
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue;
    const bindings = statement.importClause?.namedBindings;
    const exports: Record<string, unknown> = {};
    if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) {
      if (element.isTypeOnly) continue;
      const name = (element.propertyName ?? element.name).text;
      exports[name] = () => descriptor(name);
    }
    dependencies[(statement.moduleSpecifier as ts.StringLiteral).text] = exports;
  }
  dependencies['@/lib/services/tool-execution-context'] = toolContext;
  dependencies['@/lib/tools/business-policy'] = jest.requireActual('@/lib/tools/business-policy');
  dependencies['@/app/api/agents/tools/router/tool-routing-policy'] = jest.requireActual('@/app/api/agents/tools/router/tool-routing-policy');
  dependencies['@/lib/sales-contracts/tools'] = jest.requireActual('@/lib/sales-contracts/tools');
  dependencies['@/lib/hr/recruitment'] = jest.requireActual('@/lib/hr/recruitment');
  dependencies['@/app/api/agents/tools/leads_bulk_operations/assistantProtocol'] = jest.requireActual('@/app/api/agents/tools/leads_bulk_operations/assistantProtocol');
  dependencies['@/app/api/agents/tools/canvas/assistantProtocol'] = loadRuntimeModule(
    'src/app/api/agents/tools/canvas/assistantProtocol.ts', {
    '@/lib/harness/assistant-features': jest.requireActual('@/lib/harness/assistant-features'),
      '../router/tool-routing-policy': jest.requireActual('@/app/api/agents/tools/router/tool-routing-policy'),
      '@/lib/canvas/assistant/operation': jest.requireActual('@/lib/canvas/assistant/operation'),
      '@/lib/canvas/assistant/revision-access': {
        revisionTools: (scope: Parameters<typeof revisionTools>[0], run: toolContext.ToolRun) => revisionTools(scope, run, verify),
      },
    }, env);
  dependencies['./deliver-file-tool'] = { deliverFileTool: () => descriptor('deliver_file') };
  // Procurement contributes a catalog fragment rather than one descriptor.
  dependencies['@/lib/procurement/tools'] = { createProcurementTools: () => [] };
  dependencies['./command-plan-guard'] = { assertStandaloneCommandPlan: async () => {} };
  dependencies['@/lib/services/composio-service'] = { getComposioApiKeyForSite: async () => undefined };
  dependencies['@/lib/services/harness-diagnostics/tools'] = {
    refreshHarnessToolManifest: (tools: unknown) => tools, createHarnessDiagnosticTools: () => [],
  };
  dependencies['@/app/api/agents/tools/router/assistantProtocol'] = loadRuntimeModule(
    'src/app/api/agents/tools/router/assistantProtocol.ts', {
      './router-wire': jest.requireActual('@/app/api/agents/tools/router/router-wire'),
      '@/lib/tools/platform-knowledge': jest.requireActual('@/lib/tools/platform-knowledge'),
      '@/lib/tools/screen-relevance': jest.requireActual('@/lib/tools/screen-relevance'),
      '@/lib/tools/public-input-schema': jest.requireActual('@/lib/tools/public-input-schema'),
      '@/lib/tools/schema-guidance': jest.requireActual('@/lib/tools/schema-guidance'),
      '@/lib/tools/argument-contract': jest.requireActual('@/lib/tools/argument-contract'),
      './search-context': jest.requireActual('@/app/api/agents/tools/router/search-context'),
      '@/lib/connectors/tool-resolver': jest.requireActual('@/lib/connectors/tool-resolver'),
      './tool-categories': loadRuntimeModule('src/app/api/agents/tools/router/tool-categories.ts', {}),
      './tool-routing-policy': jest.requireActual('@/app/api/agents/tools/router/tool-routing-policy'),
      '@/lib/services/embeddings-service': {},
      '../catalog_commerce/batch-admin-tool': { bindCatalogBatchActor: (tool: unknown) => tool },
      './screen-access': { ...jest.requireActual('@/app/api/agents/tools/router/screen-access'),
        loadToolScreenAccess: async () => ({ isAdmin: true, blockedScreens: [] }),
        canUseToolScreen: () => true, assertToolScopeArgs: () => {}, guardToolScreen: (tool: unknown) => tool },
    });
  for (const [path, factory, name] of [
    ['record', 'recordTool', 'record'], ['record_category', 'recordCategoryTool', 'record_category'],
    ['instance_history','instanceHistoryTool','instance_history'], ['webSearch','webSearchTool','webSearch'],
  ]) dependencies[`@/app/api/agents/tools/${path}/assistantProtocol`] = { [factory]: () => descriptor(name) };
  dependencies['@/app/api/agents/tools/router/screen-access'] = {
    ...jest.requireActual('@/app/api/agents/tools/router/screen-access'),
    loadToolScreenAccess: async () => ({ isAdmin: true, blockedScreens: [] }), guardToolScreen: (tool: unknown) => tool,
  };
  return loadRuntimeModule<typeof import('../utils')>(filename, dependencies, env);
}

function fixture(environment?: 'cloud' | 'workspace',env:Record<string,string>={}) {
  const scope = { siteId: randomUUID(), instanceId: randomUUID(), userId: randomUUID() };
  const requirementId = environment ? randomUUID() : undefined;
  const workspace = ['read_files', 'exec', 'sandbox_run_command', 'deployment_create'].map(descriptor);
  const cloud = ['inspect_cloud_file', 'list_cloud_files', 'prepare_cloud_image', 'read_cloud_file', 'write_cloud_file'].map(descriptor);
  const createAssistantWorkspaceTools = jest.fn(() => workspace);
  const createCloudFileTools = jest.fn((_scope: unknown, _assertActive: () => Promise<void>) => cloud);
  const resolveAssistantFileEnvironment = jest.fn(async () => ({ environment, requirementId }));
  const assertAssistantRecoveryActive = jest.fn(async () => {});
  const executor = jest.fn(async (_messages: unknown, _instance: unknown, _options: any) => ({ messages: [] as unknown[] }));
  const verify = jest.fn(async (_args:Record<string,unknown>)=>true);
  const getTools = jest.fn(catalog(env, verify).getInstanceAssistantTools);
  const run = loadRuntimeModule<typeof import('../assistant-turn-core')>(
    'src/app/api/robots/instance/assistant/assistant-turn-core.ts', {
      './cancellation-trace': { readCancellationTrace: () => undefined },
      './orphan-step-host': orphanHost,
      'node:crypto': { createHash },
      '@/lib/services/robot-instance/plan-turn-progress': turnProgress,
      '@/lib/services/robot-instance/paid-search': jest.requireActual('@/lib/services/robot-instance/paid-search'),
      '@/lib/services/ai/customer-routing': { withCustomerOperation },
      './requirement-host': host,
      './execution-routing': { withAssistantRouting: async (_site: string, _ref: unknown, operation: () => Promise<unknown>) => operation() },
      './workspace-tools': { createAssistantWorkspaceTools },
      './deployment-tools': { createAssistantDeploymentTools: () => [] },
      './cloud-context': { resolveAssistantFileEnvironment },
      '@/lib/cloud-files/tools': { createCloudFileTools },
      '@/lib/services/billing/credit-exhaustion-message': { isInsufficientCreditsError: () => false },
      './utils': { getInstanceAssistantTools: getTools },
      './technical-support-tool': { TECHNICAL_SUPPORT_TOOL_NAME: 'request_technical_support' },
      './publish-node-binding': { resolvePublishNodeBinding: async () => null },
      '@/lib/messaging/publish-destinations': {},
      './conversation-recovery-tools': { CONVERSATION_RECOVERY_INSTRUCTION: '', getConversationRecoveryTools: () => [] },
      '@/lib/services/tool-execution-context': toolContext,
      '@/lib/services/robot-instance/assistant-respawn-policy': { SILENT_CONTINUE_PROMPT: 'Offline continuation sentinel' },
      '@/lib/services/robot-instance/assistant-recovery': { assertAssistantRecoveryActive,
        runAssistantRecoveryTool: async (_scope: unknown, _name: string, _args: unknown, execute: () => Promise<unknown>) => execute() },
      '@/lib/services/workflow-robot/execution-tracker': {},
      '@/lib/services/robot-instance/assistant-executor': { executeAssistantStep: executor },
      '@/lib/services/robot-instance/vision-message-images': {
        hydrateMessageImages: async (messages: unknown) => messages, dehydrateMessageImages: (messages: unknown) => messages,
      },
    },env).processAssistantTurn;
  const context: any = { initialMessage: 'Inspect the requested source', systemPrompt: 'Offline system', customTools: [], instance: {},
    executionOptions: { site_id: scope.siteId, instance_id: scope.instanceId, user_id: scope.userId, requirement_id: requirementId },
    recoveryScope: { ...scope, userMessageLogId: randomUUID() } };
  const exposedNames = async () => {
    const tools = executor.mock.calls[0][2].custom_tools;
    const router = tools.find((tool: any) => tool.name === 'tools');
    const listed = await router.execute({ action: 'list' });
    return { tools, router, names: [...tools.map((tool: any) => tool.name), ...listed.tools.map((tool: any) => tool.name)] };
  };
  return { scope, requirementId, workspace, cloud, createAssistantWorkspaceTools, createCloudFileTools,
    resolveAssistantFileEnvironment, assertAssistantRecoveryActive, getTools, executor, run, context, exposedNames, verify };
}

test.each(['cloud', 'workspace', undefined] as const)('canonical assistant wires persisted %s environment into the real catalog before router closure capture', async environment => {
  const f = fixture(environment);
  // Even unrelated catalog/custom additions cannot reintroduce the wrong family.
  const injected = ['read_files', 'sandbox_get_or_create', 'deployment_create', 'read_cloud_file', 'inspect_cloud_file'].map(descriptor);
  f.context.customTools = injected.filter(tool => tool.name !== 'read_files');
  await f.run(f.context, []);
  expect(f.resolveAssistantFileEnvironment).toHaveBeenCalledWith({ ...f.scope, requirementId: f.requirementId }, 'initial-preflight');
  const { names, router } = await f.exposedNames();
  expect(names).toContain('deliver_file');
  expect(await router.execute({ action: 'describe', name: 'deliver_file' })).toMatchObject({ success: true });
  if (environment === 'cloud') {
    expect(f.createAssistantWorkspaceTools).not.toHaveBeenCalled();
    expect(f.createCloudFileTools).toHaveBeenCalledWith({ ...f.scope, requirementId: f.requirementId }, expect.any(Function));
    for (const name of ['read_files', 'exec', 'sandbox_get_or_create', 'deployment_create']) expect(names).not.toContain(name);
    for (const tool of f.cloud) expect(names).toContain(tool.name);
    const denied = await router.execute({ action: 'call', name: 'deployment_create', args: '{}' });
    expect(denied.success).toBe(false);
    expect(injected.find(tool => tool.name === 'deployment_create')!.execute).not.toHaveBeenCalled();
    expect(f.executor.mock.calls[0][2].system_prompt).toContain('not an app');
  } else if (environment === 'workspace') {
    expect(f.createCloudFileTools).not.toHaveBeenCalled();
    expect(f.createAssistantWorkspaceTools).toHaveBeenCalledTimes(1);
    for (const tool of f.cloud) expect(names).not.toContain(tool.name);
    expect(names).toContain('read_files');
    for (const name of ['read_cloud_file', 'inspect_cloud_file']) {
      const denied = await router.execute({ action: 'call', name, args: '{}' });
      expect(denied.success).toBe(false);
      expect(injected.find(tool => tool.name === name)!.execute).not.toHaveBeenCalled();
    }
  } else {
    expect(f.createCloudFileTools).toHaveBeenCalledTimes(1);
    expect(f.createAssistantWorkspaceTools).toHaveBeenCalledTimes(1);
    expect(names).toEqual(expect.arrayContaining(['read_files', 'read_cloud_file', 'inspect_cloud_file']));
    expect(f.executor.mock.calls[0][2].system_prompt).toContain('never search both by default');
  }
});

test.each(['gear','plan','workflow','cloud','workspace'] as const)(
  'A6: %s keeps both independent reads without taking a live grant from a different action', async mode => {
    const environment = mode === 'cloud' || mode === 'workspace' ? mode : undefined;
    const f = fixture(environment);
    const spoof = descriptor('list_canvases');
    f.context.callerSource = 'background';
    f.context.customTools = [spoof];
    delete f.context.recoveryScope;
    if (mode === 'gear') f.context.agentType = 'gear';
    if (mode === 'workflow') f.context.instanceNodeId = randomUUID();
    if (mode === 'plan') {
      f.context.executionOptions.plan_id = randomUUID();
      f.context.customTools.push(descriptor('plan_result'));
      orphanHost.attachOrphanStepHost(f.context, async () => {});
    }
    if (environment) host.attachRequirementAssistantHost(f.context, { environment, assertActive: async () => {},
      boundary: {} as any, tools: environment === 'cloud' ? f.cloud : f.workspace, refreshContext: async () => 'Owned' });
    const inspect = jest.fn(async () => [spoof]);
    const execute = jest.fn();
    await f.run(f.context, [], undefined, {access:{...f.scope,actionId:randomUUID(),inspect,restricted:()=>false},execute});
    const { router, names } = await f.exposedNames();
    expect(names).not.toContain('list_canvases');
    for (const name of ['record','list_canvases','record_category']) {
      const result = await router.execute({action:'call',name,args:JSON.stringify({action:'list'})});
      expect(result).toMatchObject(name === 'list_canvases' ? {success:false,executed:false,code:'TOOL_SCREEN_ACCESS_DENIED'}
        : {success:true,name});
    }
    expect(inspect).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(spoof.execute).not.toHaveBeenCalled();
    expect(f.executor).toHaveBeenCalledTimes(1);
  });

test.each(['gear','plan','workflow','cloud','workspace'] as const)(
  'A6 production: %s routes revision verification between native reads, without delegating document contents', async mode=>{
    const environment=mode==='cloud'||mode==='workspace'?mode:undefined;
    const f=fixture(environment,{NODE_ENV:'production',VERCEL_ENV:'production',ASSISTANT_LIVE_FEATURES:'revision'});
    const assertActive=jest.fn(async()=>{});
    const witness:toolContext.ToolRun={host:environment?'requirement':mode==='plan'?'plan':mode==='gear'?'gear':'workflow',
      stepId:mode==='workflow'||mode==='plan'?'step-1':'',workId:randomUUID(),owner:randomUUID(),generation:0,assertActive};
    f.context.callerSource='background';
    delete f.context.recoveryScope;
    if(environment) host.attachRequirementAssistantHost(f.context,{environment,assertActive,toolRun:witness,
      boundary:{} as any,tools:environment==='cloud'?f.cloud:f.workspace,refreshContext:async()=>'Owned'});
    else if(mode==='gear') Object.assign(f.context,{executionMode:'direct',agentType:'gear',
      recoveryScope:{...f.scope,userMessageLogId:witness.workId,turnId:witness.owner,generation:0}});
    else {
      Object.assign(f.context.executionOptions,{plan_id:witness.workId,step_id:witness.stepId});
      host.attachAssistantStepResult(f.context,()=>undefined,witness);
      if(mode==='plan') orphanHost.attachOrphanStepHost(f.context,assertActive);
    }
    f.executor.mockImplementationOnce(async messages=>({messages:[...(messages as unknown[]),{role:'assistant',content:'Ready.'}]}));
    await f.run(f.context,[{role:'user',content:'Check the approved revision.'}]);
    const {router,names}=await f.exposedNames();
    if (environment) expect(router.description).toContain('# MAKINARI.md');
    expect(router.requestLocal).toBeUndefined();
    expect(names).toContain('verify_canvas_revision');
    for(const name of ['read_canvas','list_canvases','write_on_canvas']) expect(names).not.toContain(name);
    const read=(name:string)=>router.execute({action:'call',name,args:name==='verify_canvas_revision'?'{}':'{"action":"list"}'});
    expect(await read('record')).toMatchObject({success:true});
    const receipt=await read('verify_canvas_revision');
    expect(receipt).toMatchObject({success:true,result:{output:{content_read:false,revision_verified:true}}});
    expect(f.verify).toHaveBeenCalledWith(expect.objectContaining({p_actor:f.scope.userId,p_host:witness.host,
      p_site:f.scope.siteId,p_instance:f.scope.instanceId,p_work:witness.workId,p_owner:witness.owner,p_step:witness.stepId}));
    expect(JSON.stringify(receipt)).not.toContain(witness.owner);
    f.verify.mockResolvedValue(false);
    expect(await read('verify_canvas_revision')).toMatchObject({executed:false,success:false});
    expect(await read('record_category')).toMatchObject({success:true});
    expect(f.executor).toHaveBeenCalledTimes(1);
  });

test('environment binding lookup failure stops before file factories, routing, or model inference', async () => {
  const f = fixture('cloud');
  f.resolveAssistantFileEnvironment.mockRejectedValue(new Error('Offline binding conflict'));
  await expect(f.run(f.context, [])).rejects.toThrow('binding conflict');
  expect(f.createCloudFileTools).not.toHaveBeenCalled();
  expect(f.createAssistantWorkspaceTools).not.toHaveBeenCalled();
  expect(f.getTools).not.toHaveBeenCalled();
  expect(f.executor).not.toHaveBeenCalled();
});

test.each(['gear', 'sales', 'content', 'developer'])('workflow agent %s discovers delivery without standalone file factories', async agentType => {
  const f = fixture();
  f.context.agentType = agentType;
  f.context.instanceNodeId = randomUUID();
  delete f.context.recoveryScope;
  await f.run(f.context, []);
  const { router, names, tools } = await f.exposedNames();
  expect(names).toContain('deliver_file');
  expect(tools.map((tool: any) => tool.name)).not.toContain('deliver_file');
  expect(await router.execute({ action: 'call', name: 'deliver_file', args: JSON.stringify({ action: 'list' }) }))
    .toMatchObject({ success: true, result: { success: true } });
  expect(f.createCloudFileTools).not.toHaveBeenCalled();
  expect(f.createAssistantWorkspaceTools).not.toHaveBeenCalled();
});

test.each(['cloud','workspace'] as const)('a claimed %s objective discovers the common CRM tool, not a forged override',async environment=>{
  const f=fixture(environment);
  const run={...f.scope,requirementId:f.requirementId!,sessionId:randomUUID(),runId:randomUUID(),executionGeneration:2};
  const lease=randomUUID(),assertActive=jest.fn(async()=>{});
  const spoof=descriptor('leads_bulk_operations');
  f.context.customTools=[spoof];delete f.context.recoveryScope;
  host.attachRequirementAssistantHost(f.context,{environment,assertActive,boundary:{} as any,tools:[],refreshContext:async()=>'',
    toolRun:{host:'requirement',workId:run.sessionId,stepId:'',owner:run.runId,generation:2,assertActive,requirement:{run,lease}}});
  await f.run(f.context,[]);
  const {router,names}=await f.exposedNames();
  expect(names.filter((name:string)=>name===spoof.name)).toHaveLength(1);
  const description=await router.execute({action:'describe',name:spoof.name});
  expect(description.success).toBe(true);
  const exposed=JSON.stringify(description);
  for (const hidden of [lease,run.runId,run.sessionId,'"delete"','"approved"','job_submit']) expect(exposed).not.toContain(hidden);
  for(const action of ['create','assign_to_me','assign_to_member','change_status']) expect(exposed).toContain(action);
  expect(await router.execute({action:'call',name:spoof.name,args:JSON.stringify({action:'delete',lead_ids:[randomUUID()]})})).toMatchObject({success:false});
  expect(spoof.execute).not.toHaveBeenCalled();
});

test('requirement host reuses its owned tools and never opens standalone cloud/workspace factories', async () => {
  const f = fixture('cloud');
  host.attachRequirementAssistantHost(f.context, { environment: 'cloud', assertActive: async () => {},
    boundary: {} as any, tools: f.cloud, refreshContext: async () => 'Owned requirement' });
  await f.run(f.context, []);
  expect(f.resolveAssistantFileEnvironment).not.toHaveBeenCalled();
  expect(f.createCloudFileTools).not.toHaveBeenCalled();
  expect(f.createAssistantWorkspaceTools).not.toHaveBeenCalled();
  expect((await f.exposedNames()).names).toEqual(expect.arrayContaining(f.cloud.map(tool => tool.name)));
});

test('standalone cloud chat retains requirement update commands but never gains owned runner tools', async () => {
  const f = fixture('cloud');
  const requirements = descriptor('requirements');
  f.context.customTools = [requirements, descriptor('sandbox_run_command'), descriptor('deployment_create')];
  await f.run(f.context, []);
  const { tools, names } = await f.exposedNames();
  expect(names).not.toContain('sandbox_run_command');
  expect(names).not.toContain('deployment_create');
  expect(names).not.toContain('requirement_progress');
  expect(names).not.toContain('requirement_plan');
  expect(f.createCloudFileTools.mock.calls[0]).toHaveLength(2); // no runner-only allowRequirementWrite capability
  const args = { action: 'update', requirement_id: f.requirementId, title: 'Updated via user command' };
  expect(await tools.find((tool: any) => tool.name === 'requirements').execute(args)).toEqual({ success: true });
  expect(requirements.execute).toHaveBeenCalledWith(args, expect.objectContaining({ site_id: f.scope.siteId }));
});

test.each(['environment', 'requirement'] as const)('standalone cloud callback rechecks %s binding before subsequent file operations', async changed => {
  const f = fixture('cloud');
  await f.run(f.context, []);
  const assertFileContext = f.createCloudFileTools.mock.calls[0][1];
  await expect(assertFileContext()).resolves.toBeUndefined();
  f.resolveAssistantFileEnvironment.mockResolvedValue(changed === 'environment'
    ? { environment: 'workspace', requirementId: f.requirementId }
    : { environment: 'cloud', requirementId: randomUUID() });
  await expect(assertFileContext()).rejects.toThrow('binding changed');
  expect(f.resolveAssistantFileEnvironment).toHaveBeenCalledTimes(3);
  expect(f.assertAssistantRecoveryActive).toHaveBeenCalled();
  for (const tool of f.cloud) expect(tool.execute).not.toHaveBeenCalled();
});
// Real turn and router: a denied tool is neither discoverable nor callable by guessed name.
test('the unattended turn exposes only the admitted native catalog, with per-dispatch guard and no recovery session', async () => {
  const f = fixture();
  delete f.context.recoveryScope;
  f.context.callerSource = 'background';
  f.context.customTools = [descriptor('plan_result')];
  f.context.executionOptions.plan_id = randomUUID();
  const check = jest.fn(async () => {});
  orphanHost.attachOrphanStepHost(f.context, check);
  await f.run(f.context, []);
  const { names, router } = await f.exposedNames();
  expect(names).toEqual(expect.arrayContaining(['record','record_category','instance_history','webSearch','plan_result']));
  for (const name of ['start_plan','use_composio_tools','leads_bulk_operations','request_technical_support','instance_plan','hr_admin']) {
    expect(names).not.toContain(name);
    expect(await router.execute({ action:'call', name, args:'{}' })).toMatchObject({success:false});
  }
  expect(f.resolveAssistantFileEnvironment).not.toHaveBeenCalled();
  const options = f.executor.mock.calls[0][2];
  expect(options.enforceSingleTurn).toBe(true);
  check.mockRejectedValue(new Error('revoked'));
  await expect(options.executionBoundary.beforeModel({})).rejects.toThrow('revoked');
  const effect = jest.fn();
  await expect(options.executionBoundary.executeTool({}, effect)).rejects.toThrow('revoked');
  expect(effect).not.toHaveBeenCalled();
});
