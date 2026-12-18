import { randomUUID } from 'node:crypto';
import { updateInstancePlanCore } from '../update/core';
import { createInstancePlanCore } from '../create/core';
import { orphanEnrollmentAction } from '../orphan-enrollment';
import { slimListResponse } from '../plan-list-projection';
import { instancePlanTool } from '../assistantProtocol';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { requirementStepExecutionBlock } from '@/lib/services/requirement-execution-visibility';
import { getInstancePlansCore } from '../get/core';
jest.mock('@/lib/services/requirement-execution-visibility', () => ({ requirementStepExecutionBlock: jest.fn() }));

const workflowQuery: Record<string, jest.Mock> = {};
workflowQuery.select = jest.fn(() => workflowQuery);
workflowQuery.eq = jest.fn(() => workflowQuery);
workflowQuery.contains = jest.fn(() => workflowQuery);
workflowQuery.limit = jest.fn(() => workflowQuery);
workflowQuery.maybeSingle = jest.fn(async () => ({ data: null, error: null }));
const from = jest.fn(() => workflowQuery);

jest.mock('../update/core', () => ({
  updateInstancePlanCore: jest.fn(),
}));
jest.mock('../get/core', () => ({
  getInstancePlansCore: jest.fn(),
}));
jest.mock('../create/core', () => ({
  createInstancePlanCore: jest.fn(),
}));
jest.mock('@/lib/database/supabase-client', () => ({
  supabaseAdmin: { from: jest.fn() },
}));

const mockedUpdateInstancePlanCore =
  updateInstancePlanCore as jest.MockedFunction<typeof updateInstancePlanCore>;
const mockedCreateInstancePlanCore =
  createInstancePlanCore as jest.MockedFunction<typeof createInstancePlanCore>;

describe('instance plan requirement context', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (supabaseAdmin as any).from = from;
    mockedUpdateInstancePlanCore.mockResolvedValue({ success: true } as any);
    mockedCreateInstancePlanCore.mockResolvedValue({ success: true } as any);
    (requirementStepExecutionBlock as jest.Mock).mockResolvedValue(null);
  });

  it('binds list authorization to the host actor and tenant, not model params', async () => {
    (getInstancePlansCore as jest.Mock).mockResolvedValue({ success: true, data: { plans: [] } });
    const tool = instancePlanTool('site-1', 'instance-1', 'user-1');
    await expect(tool.execute({
      action: 'list', site_id: 'other-site', instance_id: 'other-instance', user_id: 'privileged-user',
    })).rejects.toThrow('current Robot');
    expect(getInstancePlansCore).not.toHaveBeenCalled();
    await tool.execute({action:'list'});
    expect(getInstancePlansCore).toHaveBeenCalledWith(
      expect.objectContaining({ site_id: 'site-1', instance_id: 'instance-1' }),
      { userId: 'user-1', internal: false },
    );
  });

  it('explains an unknown outcome without showing the internal stop code or claiming a write', () => {
    const view = slimListResponse({ data: { plans: [{ status:'paused', completion_reason:'reconciliation_required' }] } });
    expect(view).toMatchObject({ data: { plans: [{ status:'paused', pause_reason:expect.stringContaining('could not be confirmed') }] } });
    expect(JSON.stringify(view)).not.toContain('reconciliation_required');
  });

  it('lets direct Ask identify paused plans by their scoped UUID and paginate without accepting a scope override', async () => {
    const site = randomUUID(), instance = randomUUID(), actor = randomUUID(), id = randomUUID();
    const tool = instancePlanTool(site, instance, actor, undefined, true);
    (getInstancePlansCore as jest.Mock).mockResolvedValue({ success: true, data: {
      plans: [{ id, title: 'Release notes', status: 'paused', completion_reason: 'insufficient_credits' }], pagination: { has_more: true },
    } });
    const query = { action: 'list', status: 'paused', offset: 20, limit: 20 } as const;
    expect(tool.parameters.properties.status.enum).toContain('paused');
    expect(await tool.execute(query)).toMatchObject({ data: {
      plans: [{ id, title: 'Release notes', status: 'paused', pause_reason: 'insufficient_credits' }], pagination: { has_more: true },
    } });
    expect(getInstancePlansCore).toHaveBeenCalledWith({ site_id: site, instance_id: instance, user_id: actor,
      status: 'paused', offset: 20, limit: 20 }, { userId: actor, internal: false });
    for (const key of ['site_id', 'instance_id', 'user_id', 'requirement_id']) {
      await expect(tool.execute({ ...query, [key]: randomUUID() })).rejects.toThrow('current Robot');
    }
    expect(getInstancePlansCore).toHaveBeenCalledTimes(1);
  });

  it('routes direct plan authoring with a fixed server restriction, not an alternative lifecycle update', async () => {
    const site = randomUUID(), instance = randomUUID(), actor = randomUUID(), id = randomUUID();
    const tool = instancePlanTool(site, instance, actor);
    mockedUpdateInstancePlanCore.mockResolvedValue({ success:true, data:{ steps:[{result:{private:true}}] } } as any);
    expect(tool.parameters.properties.action.enum).not.toContain('execute_step');
    await expect(tool.execute({ action: 'execute_step', plan_id: id } as any)).rejects.toThrow('execution state');
    await expect(tool.execute({ action: 'update', plan_id: id, status: 'in_progress' } as any)).rejects.toThrow('execution state');
    expect(mockedUpdateInstancePlanCore).not.toHaveBeenCalled();
    await tool.execute({ action: 'create', title: 'Draft' } as any);
    expect(mockedCreateInstancePlanCore).toHaveBeenCalledWith({ site_id: site, user_id: actor, instance_id: instance, title: 'Draft' },
      { definitionOnly: true });
    await tool.execute({ action: 'create', title: 'Ready', [orphanEnrollmentAction]: id });
    expect(mockedCreateInstancePlanCore).toHaveBeenLastCalledWith({ site_id: site, user_id: actor, instance_id: instance, title: 'Ready' },
      { definitionOnly: true, enrolledAction: id });
    expect(await tool.execute({ action: 'update', plan_id: id, steps: [{ title: 'Review design' }] } as any)).toEqual({success:true,data:{id}});
    expect(mockedUpdateInstancePlanCore).toHaveBeenCalledWith(expect.objectContaining({ site_id: site, instance_id: instance,
      plan_id: id, steps: [{ title: 'Review design' }] }), { definitionOnly: true, actorId: actor });
  });

  it('binds updates to the captured requirement instead of caller input', async () => {
    const tool = instancePlanTool('site-1', 'instance-1', 'user-1', 'req-1');

    await tool.execute({
      action: 'update',
      instance_id: 'instance-1',
      plan_id: 'plan-1',
      title: 'Updated plan',
      requirement_id: 'req-other',
    } as any);

    expect(mockedUpdateInstancePlanCore).toHaveBeenCalledWith(
      expect.objectContaining({
        plan_id: 'plan-1',
        requirement_id: 'req-1',
      }),
    );
  });

  it('binds plan creation to the captured requirement context', async () => {
    const tool = instancePlanTool('site-1', 'instance-1', 'user-1', 'req-1');

    await tool.execute({
      action: 'create',
      instance_id: 'instance-1',
      title: 'Requirement plan',
      requirement_id: 'req-other',
    } as any);

    expect(mockedCreateInstancePlanCore).toHaveBeenCalledWith(
      expect.objectContaining({
        instance_id: 'instance-1',
        requirement_id: 'req-1',
      }),
    );
  });

  it('defers host state echo validation to the authoritative core without dropping metadata', async () => {
    const tool = instancePlanTool('site-1', 'instance-1', 'user-1', 'req-1');
    const steps = [{ id: 'step-1', retry_count: 3, metadata: { repair_run: { attempt_count: 3 }, custom: 'keep' } }];
    await expect(tool.execute({ action: 'update', plan_id: 'plan-1', steps } as any)).resolves.toEqual({ success: true });
    expect(mockedUpdateInstancePlanCore).toHaveBeenCalledWith(expect.objectContaining({ steps, requirement_id: 'req-1' }));
    mockedUpdateInstancePlanCore.mockRejectedValueOnce(new Error('metadata.repair_run is runner-owned'));
    await expect(tool.execute({ action: 'update', plan_id: 'plan-1', steps } as any)).rejects.toThrow('runner-owned');
  });

  it('preserves generic instance plan creation outside requirements', async () => {
    const tool = instancePlanTool('site-1', 'instance-1', 'user-1');

    await tool.execute({
      action: 'create',
      instance_id: 'instance-1',
      title: 'Generic plan',
    } as any);

    expect(mockedCreateInstancePlanCore).toHaveBeenCalledWith(
      expect.not.objectContaining({ requirement_id: expect.anything() }),
      {definitionOnly:true},
    );
  });

  it('does not grant standalone cancellation through a legacy tool host', async () => {
    const requirementTool = instancePlanTool(
      'site-1',
      'instance-1',
      'user-1',
      'req-1',
    );

    await expect(requirementTool.execute({
      action: 'update',
      instance_id: 'instance-1',
      plan_id: 'plan-1',
      status: 'cancelled',
    } as any)).rejects.toThrow('plan and step execution results are runner-owned');
    expect(mockedUpdateInstancePlanCore).not.toHaveBeenCalled();

    const genericTool = instancePlanTool('site-1', 'instance-1', 'user-1');
    await expect(genericTool.execute({
      action: 'update',
      instance_id: 'instance-1',
      plan_id: 'plan-1',
      status: 'cancelled',
    } as any)).rejects.toThrow('execution state');
    expect(mockedUpdateInstancePlanCore).not.toHaveBeenCalled();
  });

  it('does not let the interactive assistant bypass requirement step gates', async () => {
    const tool = instancePlanTool(
      'site-1',
      'instance-1',
      'user-1',
      'req-1',
    );

    await expect(tool.execute({
      action: 'execute_step',
      instance_id: 'instance-1',
      plan_id: 'plan-1',
      step_id: 'step-1',
      step_status: 'completed',
      step_output: 'Looks complete.',
    } as any)).resolves.toMatchObject({
      noop: true,
      terminal_requested: true,
      requested_status: 'completed',
    });
    expect(mockedUpdateInstancePlanCore).not.toHaveBeenCalled();
  });

  it('rejects a pretend resume before modifying a step in a held requirement', async () => {
    (requirementStepExecutionBlock as jest.Mock).mockResolvedValue('0016.sql: Technical review required');
    const result = await instancePlanTool('site', 'instance', 'user', 'req').execute({
      action: 'execute_step', plan_id: 'plan', step_id: 'step', step_status: 'in_progress', step_output: 'Resuming',
    } as any);
    expect(result).toMatchObject({ success: false, execution_started: false, code: 'requirement_execution_blocked' });
    expect(mockedUpdateInstancePlanCore).not.toHaveBeenCalled();
    expect(requirementStepExecutionBlock).toHaveBeenCalledWith('req', 'site');
  });
});
