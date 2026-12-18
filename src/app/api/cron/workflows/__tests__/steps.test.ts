import { executeScheduledWorkflowStep } from '../steps';
import { executeScheduledWorkflow } from '../workflow';
import { advanceWorkflowPlan } from '@/lib/services/workflow-robot/run-plan';
import { randomBytes } from 'node:crypto';

jest.mock('@/lib/services/workflow-robot/run-plan', () => ({ advanceWorkflowPlan: jest.fn() }));

const advance = jest.mocked(advanceWorkflowPlan);
const progress = (status: string) => ({ run_plan_id: 'plan', status, steps_completed: 1 });
beforeEach(() => { advance.mockReset(); });

it('continues a healthy plan beyond 100 checkpoints with a separate SDK step for each turn', async () => {
  expect(executeScheduledWorkflowStep.maxRetries).toBe(0);
  for (let i = 0; i < 125; i++) advance.mockResolvedValueOnce(progress('checkpointed'));
  advance.mockResolvedValue(progress('completed'));
  expect(await executeScheduledWorkflow('plan')).toEqual(progress('completed'));
  expect(advance.mock.calls).toEqual(Array.from({ length: 126 }, () => ['plan']));
});

it.each(['already_running', 'paused', 'cancelled', 'failed', 'admission_denied', 'ownership_lost',
  'reconciliation_required', 'credit_exhausted', 'plan_context_overflow', 'provider_rejected', 'no_progress', 'unknown'])
('stops on %s without replay or private state in the SDK result', async status => {
  const result = { ...progress(status), claim_token: randomBytes(24).toString('hex'), messages: [{ content: 'private turn' }] };
  advance.mockResolvedValueOnce(progress('checkpointed')).mockResolvedValueOnce(result);
  expect(await executeScheduledWorkflow('plan')).toEqual(progress(status));
  expect(advance).toHaveBeenCalledTimes(2);
});

it('does not retry or serialize an uncertain exception', async () => {
  const sensitive = randomBytes(24).toString('hex');
  advance.mockRejectedValueOnce(new Error(sensitive));
  const work = executeScheduledWorkflow('plan');
  await expect(work).rejects.toThrow('Workflow turn outcome unconfirmed');
  await expect(work).rejects.not.toThrow(sensitive);
  expect(advance).toHaveBeenCalledTimes(1);
});