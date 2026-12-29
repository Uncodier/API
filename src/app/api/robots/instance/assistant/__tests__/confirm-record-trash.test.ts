import { randomBytes, randomUUID } from 'node:crypto';
import { bindRecordTrash } from '../confirm-record-trash';
import { assertToolScreenAccess } from '@/app/api/agents/tools/router/screen-access';
import { fireWorkflowDispatch } from '@/lib/services/workflow-robot/dispatch';

jest.mock('@/app/api/agents/tools/router/screen-access',()=>({assertToolScreenAccess:jest.fn()}));
jest.mock('@/lib/services/workflow-robot/dispatch',()=>({fireWorkflowDispatch:jest.fn()}));
const scope = { siteId: randomUUID(), actorId: randomUUID(), instanceId: randomUUID(), actionId: randomUUID(), proof: randomBytes(32).toString('hex') };
const ids = [randomUUID(), randomUUID()].sort();
const rows = ids.map(id => ({ record: { id, site_id: scope.siteId, title: randomUUID() }, deletion_batch_id: randomUUID() }));
const rpc = jest.fn();
const trash = bindRecordTrash(scope, async () => rpc, async () => {});
beforeEach(() => jest.resetAllMocks());
it('previews a single selection and dispatches only verified receipts without exposing row contents', async () => {
  rpc.mockResolvedValueOnce({ review_count: 2 }).mockResolvedValueOnce(rows);
  expect(await trash(ids, false)).toEqual({ success: true, executed: false, count: 2, requires_confirmation: true });
  expect(fireWorkflowDispatch).not.toHaveBeenCalled();
  expect(await trash([...ids].reverse(), true)).toEqual({ success: true, executed: true, moved_to_trash: 2 });
  expect(rpc).toHaveBeenLastCalledWith('assistant_review_record_trash', { p_site: scope.siteId, p_instance: scope.instanceId,
    p_proof: scope.proof, p_action: scope.actionId, p_ids: ids, p_apply: true });
  expect(fireWorkflowDispatch).toHaveBeenCalledTimes(2);
  for (const row of rows) expect(fireWorkflowDispatch).toHaveBeenCalledWith({ table: 'records', op: 'delete', row: row.record,
    site_id: scope.siteId, event_id: row.deletion_batch_id });
});
it.each(['denied','unknown','wrong-target','screen'])('never dispatches or reports success after %s', async failure => {
  if (failure === 'screen') jest.mocked(assertToolScreenAccess).mockRejectedValueOnce(Error('Denied'));
  if (failure === 'denied') rpc.mockRejectedValueOnce(Error('Denied'));
  else rpc.mockResolvedValueOnce(failure === 'wrong-target' ? [rows[0], rows[0]] : null);
  expect(await trash(ids, true)).toMatchObject({ success: false, automatic_retry: false });
  expect(fireWorkflowDispatch).not.toHaveBeenCalled();
  expect(rpc).toHaveBeenCalledTimes(failure === 'screen' ? 0 : 1);
});
