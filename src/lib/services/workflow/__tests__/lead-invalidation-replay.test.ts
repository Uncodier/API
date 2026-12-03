import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { DataWorkflowService } from '../data-workflow-service';

const mockStart = jest.fn();
jest.mock('../base-workflow-service', () => ({ BaseWorkflowService: class {
  async initializeClient() { return { workflow: { start: mockStart } }; }
} }));

it('treats a duplicate provider notice as already submitted, not as a new workflow after completion', async () => {
  const service = DataWorkflowService.getInstance();
  const args = { reason: 'invalid_email' as const, email: 'absent@example.invalid', site_id: 'site', lead_id: 'lead' };
  const options = { workflowId: 'notice-key', deduplicateStart: true, async: true };
  mockStart.mockRejectedValueOnce(new WorkflowExecutionAlreadyStartedError('duplicate', options.workflowId, 'leadInvalidationWorkflow'));
  expect(await service.leadInvalidation(args, options)).toMatchObject({ success: true, status: 'already_submitted' });
  expect(mockStart).toHaveBeenCalledWith('leadInvalidationWorkflow', expect.objectContaining({
    workflowId: options.workflowId, workflowIdReusePolicy: 'REJECT_DUPLICATE', args: [args],
  }));
  mockStart.mockRejectedValueOnce(new Error('unavailable'));
  expect(await service.leadInvalidation(args, options)).toMatchObject({ success: false });
});