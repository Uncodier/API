const single = jest.fn();
const builder: Record<string, jest.Mock> = {};
builder.select = jest.fn(() => builder);
builder.eq = jest.fn(() => builder);
builder.update = jest.fn(() => builder);
builder.single = single;
const from = jest.fn(() => builder);

const resolveBacklogContextForInstance = jest.fn();
const loadRequirement = jest.fn();
const toBacklog = jest.fn();

jest.mock('@/lib/database/supabase-client', () => ({
  supabaseAdmin: { from },
}));
jest.mock('@/lib/services/requirement-backlog', () => ({
  resolveBacklogContextForInstance,
}));
jest.mock('@/lib/services/requirement-backlog-store', () => ({
  loadRequirement,
  toBacklog,
}));

import { updateInstancePlanCore } from '../update/core';
import { requirementStepExecutionBlock } from '@/lib/services/requirement-execution-visibility';
jest.mock('@/lib/services/requirement-execution-visibility', () => ({ requirementStepExecutionBlock: jest.fn() }));

const PLAN_ID = '11111111-1111-4111-8111-111111111111';
const INSTANCE_ID = '22222222-2222-4222-8222-222222222222';
const SITE_ID = '33333333-3333-4333-8333-333333333333';
const REQUIREMENT_ID = '44444444-4444-4444-8444-444444444444';

function existingPlan(steps: any[] = []) {
  return {
    site_id: SITE_ID,
    instance_id: INSTANCE_ID,
    status: 'in_progress',
    updated_at: '2026-09-18T07:00:00.000Z',
    metadata: { requirement_id: REQUIREMENT_ID },
    steps,
  };
}

describe('updateInstancePlanCore step contracts', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    single.mockReset();
    (requirementStepExecutionBlock as jest.Mock).mockResolvedValue(null);
    resolveBacklogContextForInstance.mockResolvedValue({
      requirementId: REQUIREMENT_ID,
      inProgressItemId: 'item-1',
    });
    loadRequirement.mockResolvedValue({
      backlog: { items: [{ id: 'item-1', phase_id: 'build' }] },
    });
    toBacklog.mockReturnValue({
      items: [{ id: 'item-1', phase_id: 'build' }],
    });
  });

  it('rejects an appended open-ended research step in build phase', async () => {
    single.mockResolvedValueOnce({
      data: existingPlan(),
      error: null,
    });

    await expect(updateInstancePlanCore({
      plan_id: PLAN_ID,
      instance_id: INSTANCE_ID,
      site_id: SITE_ID,
      steps: [{
        title: 'Investigate the current implementation',
        type: 'research',
        instructions: 'Keep inspecting possible problems.',
      }],
    })).rejects.toThrow('Standalone research step');

    expect(builder.update).not.toHaveBeenCalled();
  });

  describe('standalone Ask authoring is not an alternate execution path', () => {
    const actor = '55555555-5555-4555-8555-555555555555';
    const scope = { plan_id:PLAN_ID, site_id:SITE_ID, instance_id:INSTANCE_ID };
    const policy = { definitionOnly:true, actorId:actor };
    const draft = { ...existingPlan([{id:'s',title:'Draft the report',status:'pending'}]),
      status:'pending', user_id:actor, metadata:{} };
    beforeEach(() => resolveBacklogContextForInstance.mockResolvedValue({requirementId:null,inProgressItemId:null}));

    it('edits a pending step without promoting the plan to in_progress', async () => {
      single.mockResolvedValueOnce({data:draft}).mockResolvedValueOnce({data:{id:PLAN_ID}});
      await updateInstancePlanCore({...scope, steps:[{id:'s',title:'Draft the research report'}]}, policy);
      expect(builder.update.mock.calls[0][0]).not.toHaveProperty('status');
      expect(builder.update.mock.calls[0][0].steps).toEqual([expect.objectContaining({id:'s',title:'Draft the research report',status:'pending'})]);
      expect(builder.eq.mock.calls.filter(c => c[0] === 'user_id')).toEqual([['user_id',actor],['user_id',actor]]);
    });

    it.each([{ status:'cancelled' },{ progress_percentage:100 },{steps:[{id:'s',status:'completed'}]},
      {steps:[{id:'s',result:{assistant_execution:{state:'exhausted'}}}]}])('rejects implicit lifecycle or checkpoint writes: %j', async patch => {
      single.mockResolvedValueOnce({data:draft});
      await expect(updateInstancePlanCore({...scope,...patch},policy)).rejects.toThrow();
      expect(builder.update).not.toHaveBeenCalled();
    });

    it.each([{status:'cancelled'},{metadata:{workflow_run:true}},{user_id:REQUIREMENT_ID},
      {steps:[{id:'s',status:'in_progress'}]}])('does not rewrite closed, managed, foreign or started work: %j', async patch => {
      single.mockResolvedValueOnce({data:{...draft,...patch}});
      await expect(updateInstancePlanCore({...scope,steps:[{id:'s',title:'Different objective'}]},policy)).rejects.toThrow();
      expect(builder.update).not.toHaveBeenCalled();
    });
  });

  it('does not allow direct plan updates to reactivate a technically held requirement', async () => {
    single.mockResolvedValueOnce({ data: { ...existingPlan(), status: 'blocked' }, error: null });
    (requirementStepExecutionBlock as jest.Mock).mockResolvedValue('0016.sql requires technical review');
    await expect(updateInstancePlanCore({ plan_id: PLAN_ID, site_id: SITE_ID, status: 'in_progress' }))
      .rejects.toThrow('0016.sql requires technical review');
    expect(builder.update).not.toHaveBeenCalled();
  });

  it.each([
    { metadata: { repair_run: { attempt_count: 3, status: 'exhausted' } } },
    { metadata: { no_progress_adjudication: { state: 'consumed' } } },
    { metadata: { cron_cycle_id: 'forged-cycle' } },
    { metadata: { cron_execution_generation: 99 } },
    { retry_count: 0 },
    { retry_count: 99 },
  ])('rejects host execution state before writes, using stored requirement scope: %j', async patch => {
    single.mockResolvedValueOnce({ data: existingPlan([{ id: 'step-1', retry_count: 3 }]), error: null });
    await expect(updateInstancePlanCore({ plan_id: PLAN_ID, site_id: SITE_ID,
      steps: [{ id: 'step-1', ...patch }], trustedRunner: true,
    } as never)).rejects.toThrow('runner-owned');
    expect(builder.update).not.toHaveBeenCalled();
  });

  it.each([false, true])('preserves host and other metadata while accepting exact echoes=%s', async echo => {
    const metadata = { backlog_item_id: 'item-1', repair_run: { attempt_count: 3, status: 'exhausted' },
      no_progress_adjudication: { state: 'consumed' }, cron_cycle_id: 'cycle-1', cron_execution_generation: 7,
      custom: { preserved: true } };
    const step = { id: 'step-1', order: 1, title: 'Implement feature', instructions: 'Implement it',
      status: 'in_progress', retry_count: 3, metadata };
    single.mockResolvedValueOnce({ data: existingPlan([step]), error: null })
      .mockResolvedValueOnce({ data: { id: PLAN_ID }, error: null });
    await updateInstancePlanCore({ plan_id: PLAN_ID, site_id: SITE_ID,
      steps: [{ id: 'step-1', ...(echo ? { retry_count: 3 } : {}),
        metadata: { ...(echo ? JSON.parse(JSON.stringify(metadata)) : {}), diagnostic_note: 'Keep acceptance unchanged' } }],
    });
    expect(builder.update).toHaveBeenCalledWith(expect.objectContaining({ steps: [expect.objectContaining({
      retry_count: 3, metadata: { ...metadata, diagnostic_note: 'Keep acceptance unchanged' },
    })] }));
    expect(step.metadata).toEqual(metadata);
  });

  it('retains the trusted runner update path for host execution state', async () => {
    single.mockResolvedValueOnce({ data: existingPlan([{ id: 'step-1', title: 'Implement feature', status: 'in_progress', retry_count: 1 }]), error: null })
      .mockResolvedValueOnce({ data: { id: PLAN_ID }, error: null });
    const metadata = { repair_run: { status: 'exhausted', attempt_count: 3 }, cron_execution_generation: 7 };
    await updateInstancePlanCore({ plan_id: PLAN_ID, site_id: SITE_ID, steps: [{ id: 'step-1', retry_count: 3, metadata }] },
      { trustedRunner: true });
    expect(builder.update).toHaveBeenCalledWith(expect.objectContaining({ steps: [expect.objectContaining({
      retry_count: 3, metadata: expect.objectContaining(metadata),
    })] }));
  });

  it('rejects a stale selection before writing the step claim, even if the plan is in progress again', async () => {
    single.mockResolvedValueOnce({data:existingPlan(),error:null});
    await expect(updateInstancePlanCore({plan_id:PLAN_ID,site_id:SITE_ID,steps:[{id:'s',status:'in_progress'}]},
      { trustedRunner:true, expectedUpdatedAt:'2026-09-17T07:00:00.000Z' })).rejects.toThrow('Plan changed');
    expect(builder.update).not.toHaveBeenCalled();
  });

  it('normalizes an appended implementation step before persistence', async () => {
    single
      .mockResolvedValueOnce({
        data: existingPlan(),
        error: null,
      })
      .mockResolvedValueOnce({
        data: { id: PLAN_ID },
        error: null,
      });

    await updateInstancePlanCore({
      plan_id: PLAN_ID,
      instance_id: INSTANCE_ID,
      site_id: SITE_ID,
      steps: [{
        title: 'Implement contact form',
        type: 'task',
        instructions: 'Implement the real contact form.',
        requires_browser: false,
        browser_interaction_required: true,
        browser_allowed_domains: ['example.com'],
        browser_secret_names: ['SERVICE_USER'],
      }],
    });

    expect(builder.update).toHaveBeenCalledWith(
      expect.objectContaining({
        steps: [
          expect.objectContaining({
            expected_output: expect.stringContaining('Implement contact form'),
            success_criteria: expect.any(Array),
            validation_rules: expect.any(Array),
            requires_browser: true,
            requires_sandbox: true,
            browser_interaction_required: true,
            browser_allowed_domains: ['example.com'],
            browser_secret_names: ['SERVICE_USER'],
            metadata: expect.objectContaining({
              backlog_item_id: 'item-1',
            }),
          }),
        ],
      }),
    );
  });

  it('rejects an unknown explicit skill on an appended requirement step', async () => {
    single.mockResolvedValueOnce({
      data: existingPlan(),
      error: null,
    });

    await expect(updateInstancePlanCore({
      plan_id: PLAN_ID,
      instance_id: INSTANCE_ID,
      site_id: SITE_ID,
      steps: [{
        title: 'Implement contact form',
        type: 'task',
        skill: 'makinari-skill-that-does-not-exist',
        instructions: 'Implement the real contact form.',
      }],
    })).rejects.toThrow('unknown skill');

    expect(builder.update).not.toHaveBeenCalled();
  });

  it('preserves legacy empty contracts for status-only patches', async () => {
    const legacyStep = {
      id: 'step-1',
      order: 1,
      title: 'Legacy step',
      status: 'in_progress',
      expected_output: '',
      success_criteria: [],
      validation_rules: [],
      metadata: { backlog_item_id: 'item-1' },
    };
    single
      .mockResolvedValueOnce({
        data: existingPlan([legacyStep]),
        error: null,
      })
      .mockResolvedValueOnce({
        data: { id: PLAN_ID },
        error: null,
      });

    await updateInstancePlanCore({
      plan_id: PLAN_ID,
      instance_id: INSTANCE_ID,
      site_id: SITE_ID,
      steps: [{
        id: 'step-1',
        status: 'in_progress',
        actual_output: 'Still working.',
      }],
    });

    expect(builder.update).toHaveBeenCalledWith(
      expect.objectContaining({
        steps: [
          expect.objectContaining({
            expected_output: '',
            success_criteria: [],
            validation_rules: [],
          }),
        ],
      }),
    );
  });

  it('persists the runner-owned structured step result', async () => {
    const runningStep = {
      id: 'step-1',
      order: 1,
      title: 'Collect opportunities',
      status: 'in_progress',
      metadata: { backlog_item_id: 'item-1' },
    };
    single
      .mockResolvedValueOnce({
        data: existingPlan([runningStep]),
        error: null,
      })
      .mockResolvedValueOnce({
        data: { id: PLAN_ID },
        error: null,
      });

    await updateInstancePlanCore({
      plan_id: PLAN_ID,
      instance_id: INSTANCE_ID,
      site_id: SITE_ID,
      steps: [{
        id: 'step-1',
        status: 'completed',
        actual_output: '{"total_opportunities":1}',
        result: {
          status: 'completed',
          summary: 'Collected one opportunity.',
          data: { total_opportunities: 1 },
          evidence: [{ type: 'url', reference: 'https://example.com/job/1' }],
        },
      }],
    }, { trustedRunner: true });

    expect(builder.update).toHaveBeenCalledWith(
      expect.objectContaining({
        steps: [expect.objectContaining({
          status: 'completed',
          result: expect.objectContaining({
            status: 'completed',
            data: { total_opportunities: 1 },
          }),
        })],
      }),
    );
  });

  it('keeps completed steps fully immutable when status is omitted', async () => {
    const completedStep = {
      id: 'step-1',
      order: 1,
      title: 'Completed implementation',
      status: 'completed',
      actual_output: 'Verified output',
      completed_at: '2026-09-18T06:00:00.000Z',
      metadata: { backlog_item_id: 'item-1' },
    };
    single
      .mockResolvedValueOnce({
        data: existingPlan([completedStep]),
        error: null,
      })
      .mockResolvedValueOnce({
        data: { id: PLAN_ID },
        error: null,
      });

    await updateInstancePlanCore({
      plan_id: PLAN_ID,
      instance_id: INSTANCE_ID,
      site_id: SITE_ID,
      steps: [{
        id: 'step-1',
        title: 'Mutated title',
        actual_output: null,
        completed_at: null,
        backlog_item_id: 'foreign-item',
      }],
    });

    expect(builder.update).toHaveBeenCalledWith(
      expect.objectContaining({ steps: [completedStep] }),
    );
  });

  it('enforces requirement terminal protections for direct core calls', async () => {
    single.mockResolvedValueOnce({
      data: existingPlan([{ id: 'step-1', status: 'in_progress' }]),
      error: null,
    });

    await expect(updateInstancePlanCore({
      plan_id: PLAN_ID,
      instance_id: INSTANCE_ID,
      site_id: SITE_ID,
      steps: [{ id: 'step-1', status: 'completed' }],
    })).rejects.toThrow('runner-owned');

    expect(builder.update).not.toHaveBeenCalled();
  });

  it('infers requirement protection for legacy plans without metadata', async () => {
    single.mockResolvedValueOnce({
      data: {
        ...existingPlan([{ id: 'step-1', status: 'in_progress' }]),
        metadata: {},
      },
      error: null,
    });

    await expect(updateInstancePlanCore({
      plan_id: PLAN_ID,
      instance_id: INSTANCE_ID,
      site_id: SITE_ID,
      status: 'cancelled',
    })).rejects.toThrow('runner-owned');

    expect(builder.update).not.toHaveBeenCalled();
  });

  it('revives a cancelled plan when adaptation appends a runnable replacement', async () => {
    single
      .mockResolvedValueOnce({
        data: {
          ...existingPlan([{ id: 'step-1', status: 'cancelled' }]),
          status: 'cancelled',
        },
        error: null,
      })
      .mockResolvedValueOnce({
        data: { id: PLAN_ID },
        error: null,
      });

    await updateInstancePlanCore({
      plan_id: PLAN_ID,
      instance_id: INSTANCE_ID,
      site_id: SITE_ID,
      steps: [{
        title: 'Implement replacement',
        type: 'task',
        instructions: 'Implement the replacement.',
      }],
    });

    expect(builder.update).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'in_progress',
        completed_at: null,
      }),
    );
  });

  it('rejects a stale whole-plan update instead of overwriting concurrent progress', async () => {
    single
      .mockResolvedValueOnce({
        data: existingPlan([{ id: 'step-1', status: 'in_progress' }]),
        error: null,
      })
      .mockResolvedValueOnce({
        data: null,
        error: { code: 'PGRST116', message: 'The result contains 0 rows' },
      });

    await expect(updateInstancePlanCore({
      plan_id: PLAN_ID,
      instance_id: INSTANCE_ID,
      site_id: SITE_ID,
      title: 'Concurrent edit',
    })).rejects.toThrow('changed concurrently');

    expect(builder.eq).toHaveBeenCalledWith(
      'updated_at',
      '2026-09-18T07:00:00.000Z',
    );
  });
});
