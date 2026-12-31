import * as manualReport from '../../manual-step-report';
import * as cancelTrace from '../../cancellation-trace';
import * as orphanRecovery from '../../orphan-step-recovery';
import * as orphanScope from '@/app/api/cron/orphan-plans/scope';
import { saveDeniedOrphanTurn, unconfirmedOrphanBilling } from '../../orphan-credit-stop';
import * as orphanHost from '../../orphan-step-host';
import { fingerprint } from '../../orphan-effect-receipt';
import { jest } from '@jest/globals';
import { randomBytes, randomUUID } from 'node:crypto';
import { normalizeToolOperationResult } from '@/lib/services/tool-operation-result';
import { loadRuntimeModule } from '@/lib/custom-automation/test-helpers/load-runtime-module';
import { buildAssistantUserContent } from '@/lib/services/robot-instance/assistant-image-content';
import { userMessageWithHostScreen } from '../../host-screen';
import { isInsufficientCreditsError, InsufficientCreditsError } from '@/lib/services/billing/credit-exhaustion-message';
import { checkSiteInferenceAdmission } from '@/lib/services/robot-instance/assistant-inference-admission';
import type { AssistantContext } from '../../types';
import { assignedPlanSkill, buildStepExecutionPrompt, stepMessages } from '../../step-execution-prompt';
import * as stepResult from '../../step-result';
import { attachAssistantStepResult } from '../../requirement-host';
import { interruptedPauseMessage } from '../../interrupted-pause-policy';
import { privateAskInstruction } from '../../private-ask-instruction';

type AsyncMock = (...args: any[]) => Promise<any>;
type CancellationModule = typeof import('../../standalone-cancellation');
export const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

export function checkpointWriter(updateInstancePlanCore: AsyncMock, gateReadback?: typeof import('../../orphan-gate-readback'),
  cancellation?: CancellationModule) {
  return loadRuntimeModule<typeof import('../../plan-step-checkpoint')>('src/app/api/robots/instance/assistant/plan-step-checkpoint.ts', {
    '@/app/api/agents/tools/instance_plan/update/core': { updateInstancePlanCore },
    '@/app/api/cron/orphan-plans/scope': orphanScope,
    './orphan-gate-readback': gateReadback,
    './standalone-cancellation': cancellation ?? { cancelStandaloneExecution: () => { throw new Error('Unexpected test cancellation'); } },
  });
}

export function harness(cancellation?: CancellationModule) {
  const context: AssistantContext = {
    instance: { status: 'active' }, systemPrompt: 'Main assistant', customTools: [],
    initialMessage: 'Implement the plan', imageAssets: [], hasLinkedRequirement: false,
    expectedResultsAmount: 1,
    executionOptions: { provider: 'openai', instance_id: 'instance', site_id: 'site', user_id: 'user', use_sdk_tools: false },
  };
  const persisted: any = {
    id: 'plan', title: 'Test plan', status: 'in_progress', updated_at: '2026-10-01T12:00:00Z', metadata: {},
    steps: [
      { id: 'step-1', order: 1, title: 'First step', instructions: 'Implement first', status: 'pending', result: { preserved: true } },
      { id: 'step-2', order: 2, title: 'Second step', instructions: 'Implement second', status: 'pending' },
    ],
  };
  const processAssistantTurn = jest.fn<AsyncMock>();
  const confirmedPlanControlStart = jest.fn<AsyncMock>().mockResolvedValue(true);
  let revision = 0;
  const updateInstancePlanCore = jest.fn<AsyncMock>().mockImplementation(async (request, options) => {
    if (options?.expectedUpdatedAt !== undefined && options.expectedUpdatedAt !== persisted.updated_at) {
      return { success: false, error: 'Stale plan revision' };
    }
    if (request.status) persisted.status = request.status;
    for (const patch of request.steps ?? []) {
      const step = persisted.steps.find((value: any) => value.id === patch.id);
      Object.assign(step, clone(patch));
    }
    persisted.updated_at = new Date(Date.parse('2026-10-01T12:00:00Z') + ++revision).toISOString();
    return { success: true, data: { id: persisted.id, status: persisted.status, updated_at: persisted.updated_at } };
  });
  const maybeSingle = jest.fn<AsyncMock>().mockImplementation(async () => ({ data: clone(persisted), error: null }));
  const single = jest.fn<AsyncMock>().mockImplementation(async () => ({ data: clone(persisted), error: null }));
  const query: any = { maybeSingle, single };
  for (const method of ['select', 'eq', 'or', 'order', 'limit', 'contains', 'is', 'in', 'abortSignal']) query[method] = jest.fn(() => query);
  const redis = {
    set: jest.fn<AsyncMock>().mockResolvedValue('OK'),
    eval: jest.fn<AsyncMock>().mockResolvedValue(1),
  };
  const resolveAssistantPlanOwnership = jest.fn<AsyncMock>().mockImplementation(async (input: any) => {
    const requirementId = input.planRequirementId || input.contextRequirementId;
    return requirementId ? { state: 'managed', requirementId, runnable: true } : { state: 'standalone' };
  });
  const checkClaim = jest.fn<AsyncMock>().mockResolvedValue({ data: true });
  const lockRenewal = loadRuntimeModule<typeof import('../../plan-lock-renewal')>('src/app/api/robots/instance/assistant/plan-lock-renewal.ts', {
    '@/lib/utils/redis-client': { getRedisClient: () => redis },
  });
  const guard = loadRuntimeModule<typeof import('../../orphan-step-guard')>('src/app/api/robots/instance/assistant/orphan-step-guard.ts', {
    '@/lib/database/supabase-client': { supabaseAdmin: { rpc: checkClaim } },
    './plan-lock-renewal': lockRenewal,
  });
  const gateReadback = loadRuntimeModule<typeof import('../../orphan-gate-readback')>('src/app/api/robots/instance/assistant/orphan-gate-readback.ts', {
    '@/lib/database/supabase-client': { supabaseAdmin: { from: () => query } }, './orphan-effect-receipt': { fingerprint },
  });
  const planSteps: typeof import('../../plan-steps') = loadRuntimeModule<typeof import('../../plan-steps')>(
    'src/app/api/robots/instance/assistant/plan-steps.ts', {
      './cancellation-trace': cancelTrace,
      './manual-step-report': manualReport, './orphan-step-recovery': orphanRecovery, '@/app/api/cron/orphan-plans/scope': orphanScope,
      './orphan-credit-stop': { saveDeniedOrphanTurn, unconfirmedOrphanBilling }, './plan-lock-renewal': lockRenewal, './orphan-step-guard': guard, './orphan-step-host': orphanHost,
      './plan-control-store': { confirmedPlanControlStart }, './plan-step-checkpoint': checkpointWriter(updateInstancePlanCore, gateReadback, cancellation),
      '@/lib/services/workflow-robot/plan-routing': { getPlanRouting: async (_id: string, siteId: string) => ({ payer: 'platform', siteId }) },
      './execution-routing': { withAssistantRouting: async (_site: string, _ref: unknown, operation: () => Promise<unknown>) => operation() },
      '@/lib/database/supabase-client': { supabaseAdmin: { from: () => query } },
      './assistant-turn': { processAssistantTurn },
      './step-execution-prompt': { assignedPlanSkill, buildStepExecutionPrompt, stepMessages },
      './step-result': stepResult,
      './requirement-host': { attachAssistantStepResult },
      '@/lib/services/billing/credit-exhaustion-message': { isInsufficientCreditsError },
      '@/lib/services/skills-service': { SkillsService: { getSkillBySlugForSite: async () => null } },
      './skill-selection': { requiredSkillsPrompt: () => '' },
      '@/app/api/cron/shared/step-git-prompts': {
        getStepCheckpointPromptFragment: () => '', getFileFreshnessPromptFragment: () => '',
      },
      '@/lib/services/sandbox-service': { SandboxService: { WORK_DIR: '/test/workspace' } },
      '@/lib/utils/redis-client': { getRedisClient: () => redis },
      './plan-ownership': { resolveAssistantPlanOwnership },
    },
  );
  const completeUserMessageStep = jest.fn<AsyncMock>();
  const pauseUserMessageStep = jest.fn<AsyncMock>();
  const markAssistantFailedStep = jest.fn<AsyncMock>();
  const pauseInterruptedAssistantStep = jest.fn<AsyncMock>().mockResolvedValue('paused');
  const pauseAssistantForCreditsStep = jest.fn<AsyncMock>().mockResolvedValue({ message: 'Tus créditos se han agotado.', nextResetAt: '2026-11-01T00:00:00.000Z' });
  const persistUserMessageStep = jest.fn<AsyncMock>().mockResolvedValue({ id: 'user-log' });
  const prepareAssistantContext = jest.fn<AsyncMock>().mockResolvedValue(context);
  const countRecentRespawnsStep = jest.fn<AsyncMock>().mockResolvedValue(0);
  const spawnSilentContinueStep = jest.fn<AsyncMock>().mockResolvedValue(true);
  const prepareRecoveryStep = jest.fn<AsyncMock>().mockResolvedValue({ ok: true });
  const workflow = loadRuntimeModule<typeof import('../../workflow')>(
    'src/app/api/robots/instance/assistant/workflow.ts', {
      './private-ask-instruction': { privateAskInstruction },
      './desktop/steps': {},
      './host-screen': { userMessageWithHostScreen },
      workflow: { sleep: async () => undefined },
      './interrupted-pause-step': { pauseInterruptedAssistantStep }, './interrupted-pause-policy': { interruptedPauseMessage },
      '@/lib/services/robot-instance/assistant-image-content': { buildAssistantUserContent },
      '@/lib/services/billing/credit-exhaustion-message': { isInsufficientCreditsError },
      './interactive-assistant-turn': { processInteractiveAssistantTurn: processAssistantTurn },
      './steps': { prepareAssistantContext, bindDirectPromptAgentStep: async () => true },
      './plan-steps': planSteps,
      './persist-and-fail-steps': {
        persistUserMessageStep, completeUserMessageStep, markAssistantFailedStep, pauseUserMessageStep, pauseAssistantForCreditsStep,
      },
      '@/lib/services/robot-instance/assistant-respawn-policy': {
        isIncompleteTurn: (result: any) => !result.isDone || !result.text?.trim(),
        MAX_RESPAWNS: 5, SILENT_CONTINUE_PROMPT: 'silent continue',
      },
      './assistant-respawn-steps': { countRecentRespawnsStep, spawnSilentContinueStep },
      './assistant-recovery-steps': {
        prepareRecoveryStep,
        beginRecoveryStep: async () => 'saved',
        guardRecoveryStep: async () => true,
        checkpointRecoveryStep: async () => 'saved',
      },
    },
  );
  const result = (messages: any[], isDone = false, text = '') => ({
    text, messages, isDone, steps: [], output: null,
    usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 },
  });
  // The executor replaces its system message, emits the full call/reply transcript,
  // and normalizes the actual tool return before constructing steps[].toolResults.
  const toolTurn = (ctx: AssistantContext, messages: any[], calls: {
    id: string; name: string; args: Record<string, unknown>; reply: unknown;
  }[]) => ({
    ...result([{ role: 'system', content: ctx.systemPrompt }, ...messages.filter(m => m.role !== 'system'),
      { role: 'assistant', content: null, tool_calls: calls.map(({ id, name, args }) =>
        ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })) },
      ...calls.map(({ id, name, reply }) => ({ role: 'tool', name, tool_call_id: id, content: JSON.stringify(reply) })),
    ]),
    steps: [{ finishReason: 'tool_calls', toolCalls: calls.map(({ id, name, args }) => ({ toolCallId: id, toolName: name, args })),
      toolResults: calls.map(({ id, name, reply }) => ({ toolCallId: id, toolName: name, result: reply, cleanedResult: reply,
        isError: normalizeToolOperationResult(reply).outcome === 'failed' })) }],
  });
  const reportTurn = async (ctx: AssistantContext, messages: any[], args: { status: string; summary?: string; question?: string },
    otherCalls: Parameters<typeof toolTurn>[2] = []) => {
    const report = ctx.customTools.find(tool => tool.name === 'plan_result');
    return toolTurn(ctx, messages, [...otherCalls, { id: randomUUID(), name: report.name, args, reply: await report.execute(args) }]);
  };
  let effects = 0;
  const doTurn = async (_context: any, messages: any[]) => {
    effects++;
    return result([...messages, { role: 'assistant', content: null, tool_calls: [
      { id: `call-${effects}`, type: 'function', function: { name: 'write', arguments: '{}' } },
    ] }, { role: 'tool', tool_call_id: `call-${effects}`, content: `Effect ${effects} already applied` }]);
  };
  const run = (options?: Parameters<typeof workflow.runAssistantWorkflow>[13], message = 'Implement plan') => workflow.runAssistantWorkflow(context.executionOptions.instance_id, message, context.executionOptions.site_id, context.executionOptions.user_id, [], false,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, options);
  return { context, persisted, result, toolTurn, reportTurn, doTurn, effects: () => effects, run,
    checkClaim, single, resolveAssistantPlanOwnership, confirmedPlanControlStart,
    processAssistantTurn, updateInstancePlanCore, planSteps, redis, maybeSingle, query,
    completeUserMessageStep, pauseUserMessageStep, markAssistantFailedStep, pauseInterruptedAssistantStep, pauseAssistantForCreditsStep, persistUserMessageStep, prepareAssistantContext, prepareRecoveryStep, countRecentRespawnsStep, spawnSilentContinueStep };
}

// Exercise the real native catalog, capture, callback composition, checkpoint
// writer and RPC adapter. Only the model transport and DB/lock I/O are fakes.
export function cancellationFixture(orphan: boolean, mode = 'approved') {
  const { turn } = require('../assistant-turn-fixture') as typeof import('../assistant-turn-fixture');
  const claim = { plan_id: randomUUID(), instance_id: randomUUID(), user_id: randomUUID(), site_id: randomUUID(), claim_id: randomUUID() };
  const actionId = randomUUID(), detail = randomBytes(24).toString('hex');
  const rpc = jest.fn((_name: string, args: any) => ({ abortSignal: async () => {
    if (mode === 'lost') throw new Error(detail);
    return { data: { plan_id: args.p_plan_id, step_id: args.p_step_id,
      execution_id: mode === 'foreign ack' ? randomUUID() : args.p_claim_id ?? args.p_action_id,
      outcome: mode === 'denied' || mode === 'conflict' ? mode : 'cancelled' } };
  } }));
  const cancel = loadRuntimeModule<CancellationModule>('src/app/api/robots/instance/assistant/standalone-cancellation.ts', {
    '@/lib/database/supabase-client': { supabaseAdmin: { rpc } }, '@/app/api/cron/orphan-plans/scope': orphanScope,
  });
  const h = harness(cancel), actor = turn();
  delete h.persisted.steps[0].result;
  Object.assign(h.context.executionOptions, { instance_id: claim.instance_id, site_id: claim.site_id, user_id: claim.user_id });
  Object.assign(h.context.instance, { user_id: claim.user_id });
  Object.assign(h.persisted, { id: claim.plan_id, metadata: { assistant_cancel_protocol: 2 } });
  if (!orphan) Object.assign(h.context, { recoveryScope: { userMessageLogId: actionId } });
  h.processAssistantTurn.mockImplementation(actor.run);
  actor.getTools.mockImplementation(async (...args: any[]) => args[3]); // native catalog only
  const reportArgs: Record<string, unknown> = { status: 'cancelled', thought_process: detail };
  actor.executor.mockImplementation(async (messages, _instance, opts) => {
    const boundary = opts.executionBoundary;
    if (mode === 'credit') await checkSiteInferenceAdmission(boundary, async () => { throw new InsufficientCreditsError('credit'); });
    const report = opts.custom_tools.find((tool: any) => tool.name === 'plan_result');
    const call = () => ({ id: randomUUID(), type: 'function', function: { name: 'plan_result', arguments: JSON.stringify(reportArgs) } });
    const calls = [call()];
    if (mode === 'sibling' || mode === 'duplicate') calls.push(call());
    const model = { role: 'assistant', tool_calls: calls };
    if (boundary && mode !== 'old executor') {
      await boundary.beforeModel({});
      await boundary.onModelMessage(model);
    }
    const rows = [...messages, model];
    for (const [i, { id }] of calls.entries()) {
      // With a single-tool limit a sibling can be skipped before dispatch. It
      // is still a second call in the model message, not sole-report evidence.
      const execute = () => report.execute(reportArgs);
      const result = i && mode === 'sibling' ? { success: false, executed: false, status: 'skipped', error: 'single_turn_tool_limit' }
        : boundary && mode !== 'old executor' ? await boundary.executeTool({ id, name: 'plan_result', args: reportArgs }, execute) : await execute();
      rows.push({ role: 'tool', tool_call_id: id, name: 'plan_result', content: JSON.stringify(result) });
    }
    if (boundary && mode !== 'old executor' && mode !== 'unfinished') await boundary.afterTurn(rows);
    return { messages: rows, text: detail, usage: {}, steps: [], isDone: false };
  });
  return { h, actor, rpc, claim, actionId, detail, reportArgs, run: () => h.planSteps.executePlanStep(
    h.context, { id: claim.plan_id }, { id: 'step-1' }, orphan ? undefined : actionId, randomUUID(), orphan ? claim : undefined) };
}
