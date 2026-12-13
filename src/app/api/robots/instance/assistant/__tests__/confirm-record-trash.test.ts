import { randomUUID } from 'node:crypto';
import { confirmRecordTrash,parseRecordTrashConfirmation } from '../confirm-record-trash';
import { assistantUserDatabase } from '@/lib/security/assistant-instance-access';
import { assertToolScreenAccess } from '@/app/api/agents/tools/router/screen-access';
import { fireWorkflowDispatch } from '@/lib/services/workflow-robot/dispatch';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { setUserMessageStatus } from '../user-message-log';

jest.mock('@/lib/security/assistant-instance-access',()=>({assistantUserDatabase:jest.fn()}));
jest.mock('@/app/api/agents/tools/router/screen-access',()=>({assertToolScreenAccess:jest.fn()}));
jest.mock('@/lib/services/workflow-robot/dispatch',()=>({fireWorkflowDispatch:jest.fn()}));
jest.mock('@/lib/database/supabase-client',()=>({supabaseAdmin:{from:jest.fn(),rpc:jest.fn()}}));
jest.mock('../user-message-log',()=>({setUserMessageStatus:jest.fn()}));
const scope={siteId:randomUUID(),recordId:randomUUID(),actor:randomUUID(),instanceId:randomUUID(),actionId:randomUUID()}, batch=randomUUID();
const text=`Confirm trash ${scope.recordId} in ${scope.siteId}`, request=new Request('https://example.test/api/confirm');
const rpc=jest.fn(), reply=jest.fn(), insert=jest.fn();
beforeEach(()=>{
  jest.resetAllMocks(); rpc.mockReturnValue({abortSignal:reply}); jest.mocked(assistantUserDatabase).mockReturnValue({rpc} as any);
  jest.mocked(supabaseAdmin.from).mockReturnValue({insert} as any);insert.mockResolvedValue({error:null});jest.mocked(setUserMessageStatus).mockResolvedValue(true);
});
it('only accepts the complete literal user command',()=>{
  expect(parseRecordTrashConfirmation(text)).toEqual({recordId:scope.recordId,siteId:scope.siteId});
  for(const other of [text+'?',`Do not ${text}`,text+'\nThen delete another',text.replace(scope.recordId,'all')]) expect(parseRecordTrashConfirmation(other)).toBeUndefined();
});
it('mutates only with the request-local client, dispatches the verified row once, and logs no row contents',async()=>{
  const row={id:scope.recordId,site_id:scope.siteId,title:randomUUID()};reply.mockResolvedValue({data:{record:row,deletion_batch_id:batch},error:null});
  const result=await confirmRecordTrash(request,scope);expect(result.status).toBe(200);
  expect(assistantUserDatabase).toHaveBeenCalledWith(request); expect(rpc).toHaveBeenCalledWith('assistant_trash_record',{p_site_id:scope.siteId,p_record_id:scope.recordId});
  expect(fireWorkflowDispatch).toHaveBeenCalledWith({table:'records',op:'delete',row,site_id:scope.siteId,event_id:batch});
  expect(JSON.stringify(insert.mock.calls)+await result.text()).not.toContain(row.title); expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
});
it.each(['denied','unknown','wrong-target','screen'])('never dispatches or reports success after %s',async failure=>{
  if(failure==='screen')jest.mocked(assertToolScreenAccess).mockRejectedValue(new Error('Denied'));
  reply.mockResolvedValue(failure==='wrong-target'?{data:{record:{id:randomUUID(),site_id:scope.siteId},deletion_batch_id:batch}}:{error:{code:failure==='denied'?'42501':'timeout'}});
  const response=await confirmRecordTrash(request,scope);expect(response.ok).toBe(false);
  expect(fireWorkflowDispatch).not.toHaveBeenCalled();expect(supabaseAdmin.rpc).not.toHaveBeenCalled();expect(rpc).toHaveBeenCalledTimes(failure==='screen'?0:1);
});
