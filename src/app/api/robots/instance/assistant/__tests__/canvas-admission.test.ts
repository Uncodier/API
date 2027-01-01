import {randomUUID} from 'node:crypto';
import {NextRequest} from 'next/server';
import {start} from 'workflow/api';
import {POST} from '../route';
import {requestBoundAsk} from '../request-bound-ask';
jest.mock('../request-bound-ask',()=>({requestBoundAsk:jest.fn(()=>new Response())}));
import {insertUserActionLog} from '../user-message-log';
import {resolveToolRequestPrincipal} from '@/lib/security/tool-request-principal';
import {supabaseAdmin} from '@/lib/database/supabase-client';

jest.mock('workflow/api',()=>({start:jest.fn()}));
jest.mock('../workflow',()=>({runAssistantWorkflow:jest.fn()}));
jest.mock('../user-message-log',()=>({insertUserActionLog:jest.fn()}));
jest.mock('@/lib/security/tool-request-principal',()=>({resolveToolRequestPrincipal:jest.fn(),canToolPrincipalAccessSite:async()=>true}));
jest.mock('@/lib/security/assistant-instance-access',()=>({assistantInstanceAccess:async()=>200}));
jest.mock('@/lib/database/supabase-client',()=>({supabaseAdmin:{from:jest.fn()}}));
jest.mock('../execution-routing',()=>({admitAssistantRouting:async(siteId:string)=>({siteId,payer:'platform'}),supportsAskEffort:async()=>true,validateAssistantInferenceAdmission:async()=>true}));
jest.mock('../skill-selection',()=>({assistantSkillSelectionSchema:{shape:{}},approvedCommunityImport:()=>undefined,resolveAssistantSkillSelection:async()=>({skills:[],skill_mode:'auto'})}));
const SITE=randomUUID(),USER=randomUUID(),LOG=randomUUID(),INSTANCE=randomUUID();
const payload={site_id:SITE,message:'Check Canvas',instance_id:INSTANCE,request_id:'first'};
const request=(body:unknown)=>new NextRequest('https://api.example.invalid/api/robots/instance/assistant',{method:'POST',headers:{authorization:`Bearer ${randomUUID()}`},body:JSON.stringify(body)});
beforeEach(()=>{
  jest.clearAllMocks();jest.mocked(resolveToolRequestPrincipal).mockResolvedValue({internal:true,siteId:null,userId:null});
  jest.mocked(insertUserActionLog).mockImplementation(async p=>({id:p.actionId!}));
  (start as jest.Mock).mockResolvedValue({runId:'test',status:Promise.resolve('completed'),returnValue:Promise.resolve({assistant_response:'Done'})});
  (supabaseAdmin.from as jest.Mock).mockImplementation(()=>{const q:any={select:()=>q,eq:()=>q};q.single=q.maybeSingle=async()=>({data:{id:INSTANCE,site_id:SITE,user_id:USER,status:'running'}});return q;});
});
it('admits native Canvas on an ordinary direct Ask, without passing credentials or pins into a workflow', async () => {
  jest.mocked(resolveToolRequestPrincipal).mockResolvedValue({internal:false,userId:USER,siteId:SITE,userSession:true});
  const resource_context={type:'canvas',id:LOG,version:3,read_only:true,selection:[{kind:'layer',id:'clip'}]};
  const receipt=await POST(request({...payload,resource_context}));await receipt.text();
  expect(start).toHaveBeenCalledTimes(1);
  expect(requestBoundAsk).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({context:expect.objectContaining({type:'canvas',target:expect.objectContaining({readOnly:true})})}));
  const details=jest.mocked(insertUserActionLog).mock.lastCall![0].details!;
  expect(details.assistant_owner_hash).toMatch(/^[0-9a-f]{64}$/);
  expect(JSON.stringify(details)).not.toContain(jest.mocked(requestBoundAsk).mock.calls[0][1].ownerProof);
  expect(details).not.toHaveProperty('resource_context');
  expect(details).not.toHaveProperty('reasoningEffort');
  expect(jest.mocked(requestBoundAsk).mock.calls[0][1]).not.toHaveProperty('reasoningEffort');
  await (await POST(request({...payload,message:'Move it up',request_id:'new-key'}))).text();
  expect(requestBoundAsk).toHaveBeenCalledTimes(2);
  expect(jest.mocked(requestBoundAsk).mock.calls[1][1].context).toBeUndefined();
  expect(jest.mocked(requestBoundAsk).mock.calls[1][1].reasoningEffort).toBe('medium');
  expect(start).toHaveBeenCalledTimes(2);
  for (const [index,[,args]] of jest.mocked(start).mock.calls.entries()) {
    const input = jest.mocked(requestBoundAsk).mock.calls[index][1];
    expect(input.askReview).toBe('v2');
    expect(args).toEqual([INSTANCE,'',SITE,USER,[],false,undefined,undefined,undefined,undefined,
      undefined,undefined,undefined,{userMessageLogId:input.actionId,requestDeadline:expect.any(Number)}]);
    expect(JSON.stringify(args)).not.toContain(input.ownerProof);
    expect(JSON.stringify(args)).not.toContain(LOG);
  }
});
it('keeps Brain off a pinned resource even when a caller sends a level directly',async()=>{
  jest.mocked(resolveToolRequestPrincipal).mockResolvedValue({internal:false,userId:USER,siteId:SITE,userSession:true});
  const resource_context={type:'canvas',id:LOG,version:1,read_only:false,selection:[]};
  expect((await POST(request({...payload,resource_context,reasoning_effort:'astra-max'}))).status).toBe(403);
  expect(insertUserActionLog).not.toHaveBeenCalled();
});
it('rejects a malformed Canvas selector or internal hint before recording an action',async()=>{
  const body={...payload,resource_context:{type:'canvas',id:LOG,version:1,read_only:false,selection:[]}};
  expect((await POST(request(body))).status).toBe(403);
  jest.mocked(resolveToolRequestPrincipal).mockResolvedValue({internal:false,userId:USER,siteId:SITE,userSession:true});
  expect((await POST(request({...body,resource_context:{...body.resource_context,html:'not a selector'}}))).status).toBe(400);
  expect(start).not.toHaveBeenCalled();expect(insertUserActionLog).not.toHaveBeenCalled();
});

it.each([{canvas_hint:{}},{resource_context:{type:'unknown'}},{resource_context:null},
  {resource_context:{type:'canvas',id:LOG,version:1,selection:[],read_only:false,metadata:{site_id:SITE}}}])(
  'never drops an unsupported or malformed selector',async fields=>{
    jest.mocked(resolveToolRequestPrincipal).mockResolvedValue({internal:false,userId:USER,siteId:SITE,userSession:true});
    expect((await POST(request({...payload,...fields}))).status).toBe(400);
    expect(start).not.toHaveBeenCalled();expect(insertUserActionLog).not.toHaveBeenCalled();
  });
