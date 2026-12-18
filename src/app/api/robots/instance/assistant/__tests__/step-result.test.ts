import { createAssistantStepResult } from '../step-result';
import { normalizeToolOperationResult } from '@/lib/services/tool-operation-result';

describe('standalone step result intent', () => {
  it.each([
    { status: 'completed', summary: 'Delivered the analysis.' },
    { status: 'failed', summary: 'Could not obtain required input.' },
    { status: 'paused', summary: 'Collected the inventory; verification is still pending.' },
    { status: 'cancelled', summary: 'No authorized source can supply the mandatory evidence.' },
    { status: 'needs_input', question: 'Which project should be examined?' },
  ])('records explicit %s intent without external effects', async payload => {
    const capture = createAssistantStepResult();
    expect(capture.getResult()).toBeUndefined();
    expect(capture.tool.parameters.properties.status.enum).toContain(payload.status);
    const receipt = await capture.tool.execute({ ...payload, thought_process: 'Brief intent' });
    expect(receipt).toMatchObject({ success: true, accepted: true });
    if (payload.status === 'failed') expect(receipt).toMatchObject({ reported_status: 'failed' });
    expect(normalizeToolOperationResult(receipt).outcome).toBe('passed');
    expect(capture.getResult()).toEqual(payload);
    const copy = capture.getResult()!;
    copy.status = 'failed';
    expect(capture.getResult()).toEqual(payload);
    expect(await capture.tool.execute(payload)).toMatchObject({ success: false, executed: false });
  });

  it.each([{}, null, { status: 'completed' }, { status: 'paused', summary: ' ' }, { status: 'paused', question: 'Which?' },
    { status: 'needs_input', summary: 'not a question' },
    { status: 'cancelled', summary: ' ' }, { status: 'cancelled', question: 'Cancel?' },
    { status: 'completed', summary: '', question: 'Which?' }, { status: 'done', summary: 'Done' }])(
    'rejects an invalid result without consuming the result slot: %j', async payload => {
      const capture = createAssistantStepResult();
      expect(await capture.tool.execute(payload)).toMatchObject({ success: false, executed: false });
      expect(capture.getResult()).toBeUndefined();
    });
});