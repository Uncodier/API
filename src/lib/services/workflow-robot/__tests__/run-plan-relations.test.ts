// @ts-nocheck -- ESM Jest mocks are dynamically imported under the project's TS target.
import { jest } from '@jest/globals';
import { journalFixture, submit } from './durable-run-fixture';

let plan: any;
let journal: ReturnType<typeof journalFixture>;
const prepareAssistantContext = jest.fn();
const processAssistantTurn = jest.fn();

jest.unstable_mockModule('@/app/api/cron/workflows/connector-admission', () => ({ isConnectorWorkflow: async () => false }));
jest.unstable_mockModule('@/lib/database/supabase-client', () => ({
  supabaseAdmin: { from: () => ({
    select: () => ({ eq: () => ({ single: async () => ({ data: structuredClone(plan), error: null }) }) }),
  }) },
}));
journal = journalFixture(() => plan);
jest.unstable_mockModule('../turn-checkpoint', () => Object.fromEntries(Object.keys(journal).map(key => [key, (...args) => journal[key](...args)])));
jest.unstable_mockModule('@/app/api/robots/instance/assistant/assistant-context', () => ({ prepareAssistantContext }));
jest.unstable_mockModule('@/app/api/robots/instance/assistant/assistant-turn-core', () => ({ processAssistantTurn }));
jest.unstable_mockModule('@/app/api/cron/shared/step-history-builder', () => ({ fetchStepLogHistoryText: jest.fn() }));
jest.unstable_mockModule('@/lib/services/skills-service', () => ({ SkillsService: { getSkillBySlugOrName: jest.fn() } }));
jest.unstable_mockModule('../sandbox-workspace', () => ({ ensureWorkflowSandbox: jest.fn(), stopWorkflowSandbox: jest.fn() }));
jest.unstable_mockModule('../execution-claim', () => ({
  claimWorkflowRunExecution: async () => ({ token: 'claim-token' }),
  renewWorkflowRunExecutionClaim: async () => true,
  finishWorkflowRunExecution: async () => true,
}));

const { advanceWorkflowPlan } = await import('../run-plan');

beforeEach(() => {
  jest.clearAllMocks();
  journal = journalFixture(() => plan);
  plan = {
    id: 'plan-1', instance_id: 'instance-1', site_id: 'site-1', user_id: 'user-1',
    updated_at: 'r0', status: 'pending', title: 'Workflow', metadata: { workflow_run: true },
    steps: [
      { id: 'step_1', order: 1, title: 'Check', status: 'pending', type: 'task',
        instructions: 'Check the lead', max_retries: 3, metadata: { node_id: 'check' } },
      { id: 'step_2', order: 2, title: 'Happy path', status: 'pending', type: 'task',
        instructions: 'Write success', metadata: { node_id: 'success', parent_node_id: 'check', relation_context: 'on success' } },
      { id: 'step_3', order: 3, title: 'Failure path', status: 'pending', type: 'task',
        instructions: 'Handle failure', max_retries: 0,
        metadata: { node_id: 'failure', parent_node_id: 'check', relation_context: 'on fail' } },
    ],
  };
});

it('honors a nonretryable result despite remaining attempts, skips on success, and sends the failure relation to the agent', async () => {
  const prompts: string[] = [];
  prepareAssistantContext.mockImplementation(async (
    _id, _message, _site, _user, customTools, _useSdk, systemPrompt,
  ) => {
    prompts.push(systemPrompt);
    return { customTools, executionOptions: {} };
  });
  processAssistantTurn.mockImplementation(async (context, messages) => {
    if (prompts.length === 1) {
      return submit(context, messages, { status: 'failed', summary: 'Lead check failed', error: { message: 'Not found', retryable: false },
        data: {}, evidence: [], criteria: [], validation: [] });
    } else {
      await context.toolExecutionTracker.track('report', {}, async () => ({ ok: true }));
      return submit(context, messages, { status: 'completed', summary: 'Failure handled', data: {}, evidence: [], criteria: [], validation: [] });
    }
  });

  await expect(advanceWorkflowPlan('plan-1')).resolves.toMatchObject({ status: 'checkpointed', steps_completed: 0 });
  expect(processAssistantTurn).toHaveBeenCalledTimes(1);
  await expect(advanceWorkflowPlan('plan-1')).resolves.toMatchObject({ status: 'completed', steps_completed: 1 });
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain('Incoming relation: on fail');
  expect(prompts[1]).toContain('Not found');
  expect(plan.steps).toContainEqual(expect.objectContaining({ id: 'step_2', status: 'cancelled' }));
});

it('passes custom relation context and previous outputs to the agent, which can skip it safely', async () => {
  plan.steps = [
    { id: 'step_1', order: 1, title: 'Check', status: 'completed', type: 'task',
      result: { status: 'completed', data: { approved: false } }, metadata: { node_id: 'check' } },
    { id: 'step_2', order: 2, title: 'Send follow-up', status: 'pending', type: 'task',
      instructions: 'Send follow-up', metadata: {
        node_id: 'follow-up', parent_node_id: 'check', relation_context: 'when approved by customer',
      } },
  ];
  let receivedPrompt = '';
  prepareAssistantContext.mockImplementation(async (
    _id, _message, _site, _user, customTools, _useSdk, systemPrompt,
  ) => {
    receivedPrompt = systemPrompt;
    return { customTools, executionOptions: {} };
  });
  processAssistantTurn.mockImplementation(async (context, messages) => {
    return submit(context, messages, { status: 'skipped', summary: 'Customer has not approved.', data: {},
      evidence: [], criteria: [], validation: [] });
  });

  await expect(advanceWorkflowPlan('plan-1')).resolves.toMatchObject({ status: 'completed', steps_completed: 1 });
  expect(receivedPrompt).toContain('Incoming relation: when approved by customer');
  expect(receivedPrompt).toContain('"approved": false');
  expect(plan.steps).toContainEqual(expect.objectContaining({ id: 'step_2', status: 'cancelled' }));
});