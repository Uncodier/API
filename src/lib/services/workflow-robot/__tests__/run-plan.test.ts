jest.mock('@/app/api/cron/workflows/connector-admission', () => ({ isConnectorWorkflow: jest.fn(async () => false) }));
import { journalFixture, submit } from './durable-run-fixture';
let mockJournal: ReturnType<typeof journalFixture>;
const mockFinishClaim = jest.fn();
const mockClaim = jest.fn();
const mockRenewClaim = jest.fn();
const mockPatch = jest.fn();
const mockSettle = jest.fn();
const mockBegin = jest.fn();
const mockClear = jest.fn();
jest.mock('../turn-checkpoint', () => ({
  readActiveWorkflowTurn: () => mockJournal.readActiveWorkflowTurn(),
  beginWorkflowTurn: (...args: unknown[]) => mockBegin(...args),
  settleWorkflowTurn: (...args: unknown[]) => mockSettle(...args),
  clearWorkflowTurn: (...args: unknown[]) => mockClear(...args),
  patchWorkflowPlan: (...args: unknown[]) => mockPatch(...args),
}));
const mockPrepareAssistantContext = jest.fn();
const mockProcessAssistantTurn = jest.fn();
const mockEnsureWorkflowSandbox = jest.fn();
const mockStopWorkflowSandbox = jest.fn();
const mockProcurementAccess = jest.fn();
const mockPlanRouting = jest.fn();
const mockResolveCredential = jest.fn();
jest.mock('../plan-routing', () => ({ getPlanRouting: (...args: unknown[]) => mockPlanRouting(...args) }));
jest.mock('@/lib/integrations/openrouter/store', () => ({ resolveCustomerCredential: (...args: unknown[]) => mockResolveCredential(...args) }));
jest.mock('../procurement-access', () => ({
  isProcurementWorkflowTable: (table: unknown) => table === 'procurement_requests',
  assertProcurementWorkflowActorAccess: mockProcurementAccess,
}));
let mockPlan: Record<string, any>;

jest.mock('@/lib/database/supabase-client', () => ({
  supabaseAdmin: {
    from: jest.fn((table: string) => {
      if (table === 'remote_instances') return {
        select: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(),
        maybeSingle: jest.fn().mockResolvedValue({ data: { site_id: mockPlan.site_id, user_id: mockPlan.user_id }, error: null }),
      };
      if (table !== 'instance_plans') {
        throw new Error(`Unexpected table ${table}`);
      }
      return {
        select: jest.fn(() => ({
          eq: jest.fn(() => ({
            single: jest.fn().mockResolvedValue({
              data: structuredClone(mockPlan),
              error: null,
            }),
          })),
        })),
      };
    }),
  },
}));
jest.mock('@/app/api/robots/instance/assistant/assistant-context', () => ({
  prepareAssistantContext: mockPrepareAssistantContext,
}));
jest.mock('@/app/api/robots/instance/assistant/assistant-turn-core', () => ({
  processAssistantTurn: mockProcessAssistantTurn,
}));
jest.mock('@/app/api/cron/shared/step-history-builder', () => ({
  fetchStepLogHistoryText: jest.fn(),
}));
jest.mock('@/lib/services/skills-service', () => ({
  SkillsService: { getSkillBySlugOrName: jest.fn() },
}));
jest.mock('../sandbox-workspace', () => ({
  ensureWorkflowSandbox: mockEnsureWorkflowSandbox,
  stopWorkflowSandbox: mockStopWorkflowSandbox,
}));
jest.mock('../execution-claim', () => ({
  claimWorkflowRunExecution: mockClaim,
  renewWorkflowRunExecutionClaim: mockRenewClaim,
  finishWorkflowRunExecution: mockFinishClaim,
}));

import { advanceWorkflowPlan } from '../run-plan';
import { CustomerRoutingError, getExecutionRouting } from '@/lib/services/ai/customer-routing';

describe('advanceWorkflowPlan claim recovery', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPlan = {
      id: 'plan-1',
      instance_id: 'instance-1',
      site_id: 'site-1',
      user_id: 'user-1',
      parent_plan_id: 'template-1',
      title: 'Workflow run',
      status: 'pending', updated_at: 'r0',
      metadata: { workflow_run: true, dry_run: false },
      steps: [],
    };
    mockClaim.mockResolvedValue({
      token: 'claim-token',
      expiresAt: '2026-09-19T01:00:00.000Z',
    });
    mockRenewClaim.mockResolvedValue(true);
    mockFinishClaim.mockResolvedValue(true);
    mockJournal = journalFixture(() => mockPlan);
    mockPatch.mockImplementation(mockJournal.patchWorkflowPlan);
    mockSettle.mockImplementation(mockJournal.settleWorkflowTurn);
    mockBegin.mockImplementation(mockJournal.beginWorkflowTurn);
    mockClear.mockImplementation(mockJournal.clearWorkflowTurn);
    mockPrepareAssistantContext.mockImplementation(async (_id, _m, _s, _u, customTools) => ({ customTools, executionOptions: {} }));
    mockProcurementAccess.mockResolvedValue(undefined);
    mockPlanRouting.mockImplementation(async (_id, siteId) => ({ payer: 'platform', siteId }));
    mockResolveCredential.mockResolvedValue({});
  });

  it('blocks manual resume of a connector instance before routing, sandbox or model execution', async () => {
    const { isConnectorWorkflow } = await import('@/app/api/cron/workflows/connector-admission');
    jest.mocked(isConnectorWorkflow).mockResolvedValueOnce(true);
    await expect(advanceWorkflowPlan('plan-1')).rejects.toThrow('ordinary runner');
    expect(mockClaim).not.toHaveBeenCalled();
    expect(mockProcessAssistantTurn).not.toHaveBeenCalled();
    expect(mockEnsureWorkflowSandbox).not.toHaveBeenCalled();
  });

  it('restores the private customer pin before claim, ignoring mutable metadata routing', async () => {
    const routing = { payer: 'customer', siteId: 'site-1', connectionId: 'connection-1', policyVersion: 3, credentialVersion: 1 };
    mockPlan.metadata.executionRouting = { payer: 'platform', siteId: 'site-1' };
    mockPlanRouting.mockResolvedValue(routing);
    mockClaim.mockImplementationOnce(async () => {
      expect(getExecutionRouting()).toEqual(routing);
      return { token: 'claim-token' };
    });
    await advanceWorkflowPlan(mockPlan.id);
    expect(mockPlanRouting).toHaveBeenCalledWith(mockPlan.id, mockPlan.site_id);
    expect(mockResolveCredential).toHaveBeenCalledWith(routing);
    expect(getExecutionRouting()).toBeUndefined();
  });

  it('fails closed before claiming when a durable pin is missing or revoked', async () => {
    mockPlanRouting.mockRejectedValue(new Error('PLAN_ROUTING_UNAVAILABLE'));
    await expect(advanceWorkflowPlan(mockPlan.id)).rejects.toThrow('PLAN_ROUTING_UNAVAILABLE');
    expect(mockClaim).not.toHaveBeenCalled();
    expect(mockPrepareAssistantContext).not.toHaveBeenCalled();
  });

  it('rechecks purchasing actor permission before claiming or resuming execution', async () => {
    mockPlan.metadata = { workflow_run: true, trigger_payload: { table: 'procurement_requests' } };
    mockProcurementAccess.mockRejectedValue(new Error('Procurement workflow access denied'));
    await expect(advanceWorkflowPlan('plan-1')).rejects.toThrow('access denied');
    expect(mockClaim).not.toHaveBeenCalled();
    expect(mockProcessAssistantTurn).not.toHaveBeenCalled();
  });

  it('never releases a pending claim after a lost projection acknowledgement', async () => {
    mockPatch.mockRejectedValueOnce(new Error('lost reply'));
    await expect(advanceWorkflowPlan('plan-1')).resolves.toMatchObject({ status: 'reconciliation_required' });
    expect(mockFinishClaim).not.toHaveBeenCalled();
    expect(mockProcessAssistantTurn).not.toHaveBeenCalled();
  });

  it('persists the structured plan_result before completing a step', async () => {
    mockPlan.steps = [{
      id: 'step-1',
      order: 1,
      title: 'Collect opportunities',
      type: 'task',
      status: 'pending',
      instructions: 'Collect one opportunity.',
      expected_output: '{ opportunities: [] }',
      success_criteria: ['One real opportunity is returned.'],
      validation_rules: [],
      max_retries: 0,
    }];
    mockPrepareAssistantContext.mockImplementation(async (
      _instanceId: string,
      _message: string,
      _siteId: string,
      _userId: string,
      customTools: any[],
    ) => ({ customTools, executionOptions: {} }));
    mockProcessAssistantTurn.mockImplementation(async (context: any, messages) => {
      await context.toolExecutionTracker.track(
        'webSearch',
        { query: 'opportunities' },
        async () => ({ ok: true }),
      );
      return submit(context, messages, {
        status: 'completed',
        summary: 'Collected one opportunity.',
        data: {
          opportunities: [{ url: 'https://example.com/job/1' }],
          total_opportunities: 1,
        },
        evidence: [{ type: 'url', reference: 'https://example.com/job/1' }],
        criteria: [{ index: 1, passed: true, evidence: 'The URL was observed.' }],
        validation: [],
      });
    });

    await expect(advanceWorkflowPlan('plan-1')).resolves.toMatchObject({
      status: 'completed',
      steps_completed: 1,
    });
    expect(mockPatch).toHaveBeenCalledWith(mockPlan.id, expect.any(String), expect.any(String), expect.objectContaining({
      steps: [expect.objectContaining({
        id: 'step-1',
        status: 'completed',
        result: expect.objectContaining({
          status: 'completed',
          data: expect.objectContaining({ total_opportunities: 1 }),
          turns: 1,
        }),
      })],
    }));
  });

  it('keeps the same transcript past ten turns until plan_result, without retrying the step', async () => {
    mockPlan.metadata.result_contract_version = 2;
    mockPlan.steps = [{
      id: 'step-1',
      order: 1,
      title: 'Collect opportunities',
      type: 'task',
      status: 'pending',
      instructions: 'Collect one opportunity.',
      expected_output: '{ opportunities: [] }',
      success_criteria: [],
      validation_rules: [],
      max_retries: 0,
    }];
    mockPrepareAssistantContext.mockImplementation(async (
      _instanceId: string,
      _message: string,
      _siteId: string,
      _userId: string,
      customTools: any[],
    ) => ({ customTools, executionOptions: {} }));
    let calls = 0;
    mockProcessAssistantTurn.mockImplementation(async (context, messages) => {
      const n = ++calls;
      if (n > 1) expect(messages).toContainEqual({ role: 'assistant', content: `Observation ${n - 1}` });
      if (n === 105) {
        return submit(context, messages, {
          status: 'completed', summary: 'Results delivered', data: { opportunities: ['observed'] },
          evidence: [], criteria: [], validation: [],
        });
      }
      if (n > 105) throw new Error('Unexpected inference after accepted result');
      return { messages: [...messages, { role: 'assistant', content: `Observation ${n}` }], isDone: true, text: `Observation ${n}` };
    });

    for (let turn = 1; turn < 105; turn++) {
      await expect(advanceWorkflowPlan('plan-1')).resolves.toEqual({ run_plan_id: 'plan-1', status: 'checkpointed', steps_completed: 0 });
      expect(calls).toBe(turn);
      expect(mockFinishClaim).toHaveBeenLastCalledWith('plan-1', 'claim-token', 'pending');
      expect(JSON.stringify(mockPlan)).not.toContain('Observation ');
    }
    await expect(advanceWorkflowPlan('plan-1')).resolves.toMatchObject({
      status: 'completed',
      steps_completed: 1,
    });
    expect(mockProcessAssistantTurn).toHaveBeenCalledTimes(105);
    expect(mockPrepareAssistantContext).toHaveBeenCalledTimes(105);
    expect(mockPatch).toHaveBeenCalledWith(mockPlan.id, expect.any(String), expect.any(String), expect.objectContaining({
      steps: [expect.objectContaining({
        id: 'step-1',
        status: 'completed', result: expect.objectContaining({ turns: 105 }),
      })],
    }));
  });

  it.each(['ownership', 'credits', 'history'] as const)('stops before another dispatch on %s loss, not as a retryable product failure', async kind => {
    mockPlan.steps = [{ id: 'step-1', order: 1, title: 'Review', type: 'task', status: 'pending', max_retries: 3 }];
    mockPrepareAssistantContext.mockImplementation(async (_id, _message, _site, _user, customTools) => ({ customTools, executionOptions: {} }));
    mockProcessAssistantTurn.mockImplementationOnce(async (_context, messages) => {
      if (kind === 'ownership') mockRenewClaim.mockResolvedValue(false);
      return kind === 'credits' ? { creditExhausted: true } : { messages: kind === 'history' ? [] : [...messages, { role: 'assistant', content: 'Working' }], isDone: false };
    });
    await expect(advanceWorkflowPlan('plan-1')).resolves.toMatchObject({ status: { ownership: 'ownership_lost', credits: 'credit_exhausted', history: 'no_progress' }[kind] });
    expect(mockProcessAssistantTurn).toHaveBeenCalledTimes(1);
    expect(mockPlan.steps[0].status).toBe('in_progress');
    expect(mockPlan.steps[0].retry_count).toBeUndefined();
    if (kind === 'credits') expect(mockPlan.status).toBe('paused');
  });

  it('uses the materialized v2 contract in the real runner without requiring a dummy tool call', async () => {
    mockPlan.metadata.result_contract_version = 2;
    mockPlan.steps = [{ id: 'step-1', order: 1, title: 'Summarize supplied records', type: 'task',
      status: 'pending', instructions: 'Summarize the supplied input.', expected_output: '{ summary: "" }', max_retries: 0 }];
    mockPrepareAssistantContext.mockImplementation(async (_id, _message, _site, _user, customTools) => ({ customTools, executionOptions: {} }));
    mockProcessAssistantTurn.mockImplementation(async (context, messages) => {
      return submit(context, messages, {
        status: 'completed', summary: 'Input summarized.', data: { summary: 'Three supplied records.' },
        evidence: [], criteria: [], validation: [],
      });
    });
    await expect(advanceWorkflowPlan('plan-1')).resolves.toMatchObject({ status: 'completed', steps_completed: 1 });
    expect(mockProcessAssistantTurn).toHaveBeenCalledTimes(1);
    expect(mockPatch).toHaveBeenCalledWith(mockPlan.id, expect.any(String), expect.any(String), expect.objectContaining({ steps: [expect.objectContaining({
      status: 'completed', result: expect.objectContaining({ observations: expect.arrayContaining([
        expect.objectContaining({ name: 'tool-execution', severity: 'warning' }),
      ]) }),
    })] }));
  });

  it('restores structured outputs from completed steps when a run resumes', async () => {
    mockPlan.steps = [
      {
        id: 'step-1',
        order: 1,
        title: 'Collect opportunities',
        type: 'task',
        status: 'completed',
        actual_output: '{"total_opportunities":1}',
        result: {
          status: 'completed',
          summary: 'Collected one opportunity.',
          data: { total_opportunities: 1 },
          evidence: [],
        },
      },
      {
        id: 'step-2',
        order: 2,
        title: 'Summarize opportunities',
        type: 'task',
        status: 'pending',
        instructions: 'Summarize {{steps.step_1.total_opportunities}} opportunities.',
        expected_output: '{ summary: "" }',
        success_criteria: [],
        validation_rules: [],
        max_retries: 0,
      },
    ];
    let receivedSystemPrompt = '';
    mockPrepareAssistantContext.mockImplementation(async (
      _instanceId: string,
      _message: string,
      _siteId: string,
      _userId: string,
      customTools: any[],
      _useSdkTools: boolean,
      systemPrompt: string,
    ) => {
      receivedSystemPrompt = systemPrompt;
      return { customTools, executionOptions: {} };
    });
    mockProcessAssistantTurn.mockImplementation(async (context: any, messages) => {
      await context.toolExecutionTracker.track(
        'report',
        { action: 'summarize' },
        async () => ({ success: true }),
      );
      return submit(context, messages, {
        status: 'completed',
        summary: 'Summarized the opportunity.',
        data: { summary: 'One opportunity was found.' },
        evidence: [],
        criteria: [],
        validation: [],
      });
    });

    await expect(advanceWorkflowPlan('plan-1')).resolves.toMatchObject({
      status: 'completed',
      steps_completed: 2,
    });
    expect(receivedSystemPrompt).toContain('Summarize 1 opportunities.');
    expect(receivedSystemPrompt).toContain('"total_opportunities": 1');
  });

  it('requests an isolated browser sandbox for the current run', async () => {
    mockPlan.steps = [{
      id: 'step-browser',
      order: 1,
      title: 'Open marketplace',
      type: 'task',
      status: 'pending',
      instructions: 'Open the marketplace.',
      expected_output: '{ title: "" }',
      success_criteria: [],
      validation_rules: [],
      requires_browser: true,
      browser_allowed_domains: ['example.com', '*.example.com'],
      max_retries: 0,
    }];
    mockEnsureWorkflowSandbox.mockImplementation(async ({ persistId }) => {
      await persistId('sandbox-for-plan-1');
      return {
      sandboxId: 'sandbox-for-plan-1',
      tools: [],
      environmentKeys: ['SERVICE_USER'],
      browserReady: true,
    }; });
    mockPrepareAssistantContext.mockImplementation(async (
      _instanceId: string,
      _message: string,
      _siteId: string,
      _userId: string,
      customTools: any[],
    ) => ({ customTools, executionOptions: {} }));
    mockProcessAssistantTurn.mockImplementation(async (context: any, messages) => {
      await context.toolExecutionTracker.track(
        'sandbox_browser',
        { action: 'open' },
        async () => ({ ok: true }),
      );
      await context.toolExecutionTracker.track(
        'sandbox_browser',
        { action: 'snapshot' },
        async () => ({ ok: true }),
      );
      return submit(context, messages, {
        status: 'completed',
        summary: 'Opened the marketplace.',
        data: { title: 'Marketplace' },
        evidence: [],
        criteria: [],
        validation: [],
      });
    });

    await expect(advanceWorkflowPlan('plan-1')).resolves.toMatchObject({
      status: 'completed',
    });
    expect(mockEnsureWorkflowSandbox).toHaveBeenCalledWith(expect.objectContaining({
      runPlanId: 'plan-1',
      requiresBrowser: true,
      browserAllowedDomains: ['example.com', '*.example.com'],
      browserSecretNames: [],
    }));
    expect(mockEnsureWorkflowSandbox).not.toHaveBeenCalledWith(
      expect.objectContaining({ runPlanId: 'template-1' }),
    );
    expect(mockStopWorkflowSandbox).toHaveBeenCalledWith('sandbox-for-plan-1', { planId: 'plan-1', siteId: 'site-1' });
  });

  const ordinaryStep = () => ({ id: 'step-1', order: 1, type: 'task', status: 'pending', title: 'Observe',
    instructions: 'Observe the result', retry_count: 0, max_retries: 3 });
  const completed = { status: 'completed', summary: 'Observed.', data: { count: 1 }, evidence: [], criteria: [], validation: [] };
  const failed = { ...completed, status: 'failed', summary: 'Not yet', error: { message: 'Operation not performed', retryable: true } };
  const work = async (_context: any, history: any[]) => ({ messages: [...history, { role: 'assistant', content: 'Observation.' }], isDone: false });

  it('checks the fresh post-claim step and refuses a legacy in-flight step anywhere on the graph', async () => {
    mockPlan.steps = [ordinaryStep()];
    mockClaim.mockImplementationOnce(async () => {
      mockPlan.steps.push({ ...ordinaryStep(), id: 'step-2', order: 2, status: 'in_progress' });
      return { token: 'claim-token' };
    });
    await expect(advanceWorkflowPlan(mockPlan.id)).resolves.toMatchObject({ status: 'reconciliation_required' });
    expect(mockBegin).not.toHaveBeenCalled();
    expect(mockEnsureWorkflowSandbox).not.toHaveBeenCalled();
    expect(mockProcessAssistantTurn).not.toHaveBeenCalled();
  });

  it.each(['begin','business','settle'] as const)('never replays an uncertain %s, even on reclaim', async kind => {
    mockPlan.steps = [ordinaryStep()];
    if (kind === 'begin') mockBegin.mockImplementationOnce(async (...args: Parameters<typeof mockJournal.beginWorkflowTurn>) => {
      await mockJournal.beginWorkflowTurn(...args); throw new Error('Acknowledgement lost');
    });
    mockProcessAssistantTurn.mockImplementation(kind === 'business' ? async () => { throw new Error('Ambiguous send'); } : work);
    if (kind === 'settle') mockSettle.mockRejectedValueOnce(new Error('Lost before settlement'));
    await expect(advanceWorkflowPlan(mockPlan.id)).resolves.toMatchObject({ status: 'reconciliation_required' });
    await expect(advanceWorkflowPlan(mockPlan.id)).resolves.toMatchObject({ status: 'reconciliation_required' });
    expect(mockProcessAssistantTurn).toHaveBeenCalledTimes(kind === 'begin' ? 0 : 1);
    expect(mockBegin).toHaveBeenCalledTimes(1);
    expect(mockPlan.steps[0].retry_count).toBe(0);
    expect(mockFinishClaim.mock.calls.some(args => args[2] === 'pending')).toBe(false);
  });

  it.each(['definition','attempt','owner'] as const)('does not restore a ready history against changed %s', async kind => {
    mockPlan.steps = [ordinaryStep()]; mockProcessAssistantTurn.mockImplementation(work);
    await expect(advanceWorkflowPlan(mockPlan.id)).resolves.toMatchObject({ status: 'checkpointed' });
    if (kind === 'attempt') ++mockPlan.steps[0].retry_count;
    if (kind === 'definition') mockPlan.steps[0].instructions += ' changed';
    if (kind === 'owner') mockPlan.user_id = 'another-owner';
    await expect(advanceWorkflowPlan(mockPlan.id)).resolves.toMatchObject({ status: 'reconciliation_required' });
    expect(mockBegin).toHaveBeenCalledTimes(1);
    expect(mockProcessAssistantTurn).toHaveBeenCalledTimes(1);
  });

  it.each(['not_applied','applied','cleared'] as const)('recovers accepted result on lost %s acknowledgement without inference', async kind => {
    mockPlan.metadata.result_contract_version = 2;
    mockPlan.steps = [ordinaryStep()];
    mockProcessAssistantTurn.mockImplementationOnce((context, messages) => submit(context, messages, completed));
    if (kind === 'cleared') mockClear.mockImplementationOnce(async (...args: Parameters<typeof mockJournal.clearWorkflowTurn>) => {
      await mockJournal.clearWorkflowTurn(...args); throw new Error('Clear reply lost');
    });
    else mockPatch.mockImplementationOnce(mockJournal.patchWorkflowPlan).mockImplementationOnce(async (...args: Parameters<typeof mockJournal.patchWorkflowPlan>) => {
      if (kind === 'applied') await mockJournal.patchWorkflowPlan(...args);
      throw new Error('Public projection reply lost');
    });
    await expect(advanceWorkflowPlan(mockPlan.id)).resolves.toMatchObject({ status: 'reconciliation_required' });
    expect(mockFinishClaim).not.toHaveBeenCalled();
    await expect(advanceWorkflowPlan(mockPlan.id)).resolves.toMatchObject({ status: 'completed', steps_completed: 1 });
    expect(mockProcessAssistantTurn).toHaveBeenCalledTimes(1);
    expect(mockPlan.steps[0].result).toMatchObject({ ...completed, turns: 1 });
  });

  it('a failed report projection with a lost clear ack is applied once, preserving retry and independent attempt provenance', async () => {
    mockPlan.steps = [ordinaryStep()];
    mockProcessAssistantTurn.mockImplementationOnce(async (context, messages) => {
      await context.toolExecutionTracker.track('report', {}, async () => ({ ok: true }));
      return submit(context, messages, failed);
    }).mockImplementationOnce(async (context, messages) => {
      expect(context.toolExecutionTracker.snapshot()).toEqual([]);
      expect(messages).toEqual([{ role: 'user', content: expect.stringContaining('retry 1') }]);
      await context.toolExecutionTracker.track('report', {}, async () => ({ ok: true }));
      return submit(context, messages, completed);
    });
    mockClear.mockRejectedValueOnce(new Error('Clear omitted'));
    await expect(advanceWorkflowPlan(mockPlan.id)).resolves.toMatchObject({ status: 'reconciliation_required' });
    await expect(advanceWorkflowPlan(mockPlan.id)).resolves.toMatchObject({ status: 'checkpointed' });
    expect(mockProcessAssistantTurn).toHaveBeenCalledTimes(1);
    expect(mockPlan.steps[0].retry_count).toBe(1);
    await expect(advanceWorkflowPlan(mockPlan.id)).resolves.toMatchObject({ status: 'completed' });
    expect(mockProcessAssistantTurn).toHaveBeenCalledTimes(2);
    expect(mockPrepareAssistantContext.mock.calls.at(-1)?.[6]).toContain('Operation not performed');
    expect(mockPlan.steps[0].result.executions).toEqual([expect.objectContaining({ id: 'exec_1' })]);
  });

  it('restores host receipts and the same workspace after yield; stops only once at terminal completion', async () => {
    mockPlan.steps = [{ ...ordinaryStep(), requires_sandbox: true, metadata: { mcp_actions: [{ tool: 'report' }] } }];
    mockEnsureWorkflowSandbox.mockImplementation(async ({ requiredStoredId, persistId }) => {
      if (requiredStoredId) expect(requiredStoredId).toBe('sandbox-for-plan-1');
      else await persistId('sandbox-for-plan-1');
      return { sandboxId: 'sandbox-for-plan-1', tools: [], environmentKeys: [], browserReady: false };
    });
    mockProcessAssistantTurn.mockImplementationOnce(async (context, messages) => {
      await context.toolExecutionTracker.track('report', {}, async () => ({ ok: true }));
      return work(context, messages);
    }).mockImplementationOnce(async (context, messages) => {
      await context.toolExecutionTracker.track('anotherRead', {}, async () => ({ ok: true }));
      return submit(context, messages, completed);
    });
    await expect(advanceWorkflowPlan(mockPlan.id)).resolves.toMatchObject({ status: 'checkpointed' });
    expect(mockStopWorkflowSandbox).not.toHaveBeenCalled();
    await expect(advanceWorkflowPlan(mockPlan.id)).resolves.toMatchObject({ status: 'completed' });
    expect(mockEnsureWorkflowSandbox.mock.calls[1][0].requiredStoredId).toBe('sandbox-for-plan-1');
    expect(mockPlan.steps[0].result.executions.map((x: any) => [x.id, x.tool])).toEqual([['exec_1','report'],['exec_2','anotherRead']]);
    expect(mockStopWorkflowSandbox).toHaveBeenCalledTimes(1);
  });

  it.each(['credit_exhausted','plan_context_overflow','provider_rejected'])('parks a witnessed %s without repeating inference', async reason => {
    mockPlan.steps = [ordinaryStep()];
    mockProcessAssistantTurn.mockImplementationOnce(async () => {
      if (reason === 'provider_rejected') throw Object.assign(new Error('Refused'), { name: 'ModelResponseRejectedError' });
      return reason === 'credit_exhausted' ? { creditExhausted: true } : { planContextOverflow: true, messages: [] };
    });
    await expect(advanceWorkflowPlan(mockPlan.id)).resolves.toMatchObject({ status: reason });
    expect(mockPlan).toMatchObject({ status: 'paused', metadata: { workflow_stop_reason: reason } });
    expect(await mockJournal.readActiveWorkflowTurn()).toMatchObject({ phase: 'ready', payload: { turns: 0 } });
    await expect(advanceWorkflowPlan(mockPlan.id)).resolves.toMatchObject({ status: reason });
    expect(mockClaim).toHaveBeenCalledTimes(1);
    // Explicit authorized resume changes public status; a new running CAS, not
    // the repeated messages, supplies the fresh customer billing operation ID.
    mockJournal.authorizeResume();
    mockProcessAssistantTurn.mockImplementationOnce(work);
    await expect(advanceWorkflowPlan(mockPlan.id)).resolves.toMatchObject({ status: 'checkpointed' });
    expect(mockProcessAssistantTurn.mock.calls[1][1]).toEqual(mockProcessAssistantTurn.mock.calls[0][1]);
    expect(mockProcessAssistantTurn.mock.calls[1][2]).not.toEqual(mockProcessAssistantTurn.mock.calls[0][2]);
    expect((await mockJournal.readActiveWorkflowTurn()).payload.stopReason).toBeUndefined();
  });

  it('reprojects a lost public pause from private stop intent, without granting another model attempt', async () => {
    mockPlan.steps = [ordinaryStep()];
    mockProcessAssistantTurn.mockResolvedValueOnce({ creditExhausted: true });
    mockPatch.mockImplementationOnce(mockJournal.patchWorkflowPlan).mockRejectedValueOnce(new Error('Pause ack lost'));
    await expect(advanceWorkflowPlan(mockPlan.id)).resolves.toMatchObject({ status: 'reconciliation_required' });
    expect(await mockJournal.readActiveWorkflowTurn()).toMatchObject({ phase: 'ready', payload: { stopReason: 'credit_exhausted', turns: 0 } });
    expect(mockPlan.status).toBe('in_progress');
    await expect(advanceWorkflowPlan(mockPlan.id)).resolves.toMatchObject({ status: 'credit_exhausted' });
    expect(mockPlan.status).toBe('paused');
    expect(mockBegin).toHaveBeenCalledTimes(1);
    expect(mockProcessAssistantTurn).toHaveBeenCalledTimes(1);
  });

  it('never interprets a post-tool apparent funding or context denial as a safe predispatch stop', async () => {
    mockPlan.steps = [ordinaryStep()];
    mockProcessAssistantTurn.mockImplementationOnce(async context => {
      const boundary = context.executionOptions.executionBoundary;
      expect(boundary.singleProviderAttempt).toBe(true);
      await boundary.beforeModel({});
      await boundary.executeTool({}, async () => ({ ok: true }));
      return { creditExhausted: true, messages: [] };
    });
    await expect(advanceWorkflowPlan(mockPlan.id)).resolves.toMatchObject({ status: 'reconciliation_required' });
    expect(mockPlan.status).toBe('paused');
    expect(await mockJournal.readActiveWorkflowTurn()).toMatchObject({ phase: 'running' });
    expect(mockFinishClaim).not.toHaveBeenCalled();
  });

  it('keeps an ambiguous returned mutation receipt fenced, just like a lost reply', async () => {
    mockPlan.steps = [ordinaryStep()];
    const writer = jest.fn(async () => ({success:false, name:'record',code:'TOOL_OUTCOME_UNKNOWN',automatic_retry:false}));
    mockProcessAssistantTurn.mockImplementationOnce(async (ctx, messages) => {
      await ctx.executionOptions.executionBoundary.executeTool({id:'write',name:'tools',args:{action:'call',name:'record'}},writer);
      return work(ctx,messages);
    });
    for (let i=0;i<2;i++) await expect(advanceWorkflowPlan(mockPlan.id)).resolves.toMatchObject({status:'reconciliation_required'});
    expect(writer).toHaveBeenCalledTimes(1);
    expect(mockSettle).not.toHaveBeenCalled();
    expect(mockFinishClaim).not.toHaveBeenCalled();
  });

  it('never reopens a customer receipt after an unrecognized or uncertain routing failure', async () => {
    mockPlan.steps = [ordinaryStep()];
    mockProcessAssistantTurn.mockRejectedValueOnce(new CustomerRoutingError('UNCERTAIN_CUSTOMER_DISPATCH'));
    await expect(advanceWorkflowPlan(mockPlan.id)).resolves.toMatchObject({ status: 'reconciliation_required' });
    expect(await mockJournal.readActiveWorkflowTurn()).toMatchObject({ phase: 'running' });
    expect(mockFinishClaim).not.toHaveBeenCalled();
  });

  it.each(['paused','cancelled','deadline'])('honors %s before another inference or release as checkpointed', async stop => {
    mockPlan.steps = [ordinaryStep()];
    if (stop !== 'deadline') mockPlan.status = stop;
    const outcome = await advanceWorkflowPlan(mockPlan.id, stop === 'deadline' ? { deadline: Date.now() - 1 } : undefined);
    expect(outcome.status).toBe(stop === 'deadline' ? 'deadline_reached' : stop);
    expect(mockBegin).not.toHaveBeenCalled();
    expect(mockProcessAssistantTurn).not.toHaveBeenCalled();
    if (stop === 'cancelled') expect(mockFinishClaim).toHaveBeenCalledWith(mockPlan.id, 'claim-token', 'cancelled');
    else expect(mockClaim).not.toHaveBeenCalled();
  });
});
