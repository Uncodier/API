import { randomUUID } from 'node:crypto';
import { runCronAppsWorkflow } from '@/app/api/cron/requirements-apps/workflow';
import { runRequirementCycle } from '@/app/api/robots/instance/assistant/requirement-runtime';
import type { RequirementRun } from '../requirement-types';

const rpc = jest.fn();
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { rpc: (...args: any[]) => rpc(...args) } }));
jest.mock('@/app/api/robots/instance/assistant/requirement-runtime', () => ({ runRequirementCycle: jest.fn() }));
const worker = jest.mocked(runRequirementCycle);
const run = (): RequirementRun => ({ requirementId: randomUUID(), siteId: randomUUID(), sessionId: randomUUID(),
  instanceId: randomUUID(), userId: randomUUID(), runId: `agent-cron-${randomUUID()}`, executionGeneration: 4 });

beforeEach(() => { jest.resetAllMocks(); process.env.REQUIREMENT_HANDOFF_REHEARSAL = '1'; });
afterEach(() => { delete process.env.REQUIREMENT_HANDOFF_REHEARSAL; });

test.each([1, 241])('R1: %i simulated physical windows in one workflow, no timer, scheduler selection or turn quota', async count => {
  const first = run();
  rpc.mockImplementation(async (name, args) => {
    expect(name).toBe('transfer_requirement_checkpoint');
    expect(args).toMatchObject({ p_requirement_id: first.requirementId, p_session_id: first.sessionId, p_generation: 4 });
    if (args.p_mode === 'offer') return { data: { state: 'offered', run_id: `agent-next-${args.p_version}-${randomUUID()}` } };
    return { data: { state: 'acquired', run_id: `agent-work-${args.p_version ?? 0}-${randomUUID()}` } };
  });
  let version = 0;
  worker.mockImplementation(async (owned, offer) => {
    expect(owned.runId).toMatch(/^agent-work-/);
    if (++version < count) await offer!(version);
    return { reqId: first.requirementId, sessionId: first.sessionId, status: version < count ? 'running' : 'completed' };
  });
  expect(await runCronAppsWorkflow(first)).toMatchObject({ status: 'completed' });
  expect(rpc).toHaveBeenCalledTimes(count * 2 - 1);
  expect(worker).toHaveBeenCalledTimes(count);
});

test('R7: no replay after lost transfer acknowledgement or concurrent denial', async () => {
  const first = run();
  rpc.mockResolvedValueOnce({ data: { state: 'acquired', run_id: `agent-work-0-${randomUUID()}` } })
    .mockResolvedValueOnce({ error: { message: 'Lost reply' } }).mockResolvedValueOnce({ data: { state: 'denied' } });
  worker.mockImplementation(async (_, offer) => {
    await offer!(1);
    return { reqId: first.requirementId, sessionId: first.sessionId, status: 'running' };
  });
  await expect(runCronAppsWorkflow(first)).rejects.toThrow('Unconfirmed requirement checkpoint transfer');
  expect(await runCronAppsWorkflow(first)).toMatchObject({ status: 'not_claimed' });
  expect(worker).toHaveBeenCalledTimes(1);
});

test('R10: an unpromoted worker cannot infer a permit from a running status', async () => {
  delete process.env.REQUIREMENT_HANDOFF_REHEARSAL;
  const first = run();
  worker.mockResolvedValue({ reqId: first.requirementId, sessionId: first.sessionId, status: 'running' });
  await runCronAppsWorkflow(first);
  await expect(runCronAppsWorkflow({ ...first, runId: 'agent-next-5-test' })).rejects.toThrow('compatible worker');
  await expect(runCronAppsWorkflow({ ...first, runId: `agent-work-5-${randomUUID()}` })).rejects.toThrow('compatible worker');
  expect(worker).toHaveBeenCalledTimes(1);
  expect(rpc).not.toHaveBeenCalled();
});

test('a resumed worker cannot re-offer the checkpoint it consumed, even with a new run ID', async () => {
  const first = run();
  rpc.mockResolvedValueOnce({ data:{state:'acquired',run_id:`agent-work-0-${randomUUID()}`} })
    .mockResolvedValueOnce({ data:{state:'offered',run_id:`agent-next-3-${randomUUID()}`} })
    .mockResolvedValueOnce({ data:{state:'acquired',run_id:`agent-work-3-${randomUUID()}`} });
  worker.mockImplementation(async (_, offer) => {
    await offer!(3);
    return {reqId:first.requirementId,sessionId:first.sessionId,status:'running'};
  });
  await expect(runCronAppsWorkflow(first)).rejects.toThrow('did not advance');
  expect(rpc.mock.calls.map(([,args])=>args.p_mode)).toEqual(['start','offer','consume']);
  expect(worker).toHaveBeenCalledTimes(2);
});

test('a consume response for a different revision cannot start the next inference', async () => {
  const first=run();
  rpc.mockResolvedValueOnce({data:{state:'acquired',run_id:`agent-work-0-${randomUUID()}`}})
    .mockResolvedValueOnce({data:{state:'offered',run_id:`agent-next-5-${randomUUID()}`}})
    .mockResolvedValueOnce({data:{state:'acquired',run_id:`agent-work-6-${randomUUID()}`}});
  worker.mockImplementationOnce(async (_,offer)=>{
    await offer!(5);
    return {reqId:first.requirementId,sessionId:first.sessionId,status:'running'};
  });
  await expect(runCronAppsWorkflow(first)).rejects.toThrow('Unconfirmed requirement checkpoint transfer');
  expect(worker).toHaveBeenCalledTimes(1);
});
