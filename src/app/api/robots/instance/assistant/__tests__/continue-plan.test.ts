import { randomUUID } from 'node:crypto';
import { isPlanContinueCommand, priorPlanTarget, resolveContinuePlan } from '../continue-plan';
import { assistantUserDatabase } from '@/lib/security/assistant-instance-access';
import { parseRecoveryExecution } from '@/lib/services/robot-instance/assistant-recovery-schema';
import { harness } from './helpers/plan-exhaustion-runtime';

jest.mock('@/lib/security/assistant-instance-access', () => ({ assistantUserDatabase: jest.fn() }));
const planId = randomUUID(), actor = randomUUID();
const call = (args: Record<string, unknown>, result: Record<string, unknown>) => [
  { role:'assistant',tool_calls:[{ id:'call',function:{ name:'instance_plan',arguments:JSON.stringify(args) } }] },
  { role:'tool',name:'instance_plan',tool_call_id:'call',content:JSON.stringify(result) },
];
const direct = { user_id:actor, source:'assistant_route', status:'completed', caller:'interactive', mode:'direct',
  messages:call({action:'execute_step',step_status:'completed',plan_id:planId}, {success:true,execution_started:false,data:{id:planId}}) };
const options = { executionMode:'harness' as const, callerSource:'interactive' as const, resumePlanId:planId, userMessageLogId:'user-log' };

it('only recognizes an explicit continue command, not a status question or an instruction about another task', () => {
  for (const text of ['continua','Continúa el plan.','Continue','resume the plan','Reanudar']) expect(isPlanContinueCommand(text)).toBe(true);
  for (const text of ['¿continúa?', 'continue researching something else', 'do not resume', 'what next?', 'continue?']) expect(isPlanContinueCommand(text)).toBe(false);
});
it('uses executor-owned waiting targets and recognizes earlier completed-step and plan-creation receipts', () => {
  expect(priorPlanTarget(direct,actor)).toBe(planId);
  const harnessTurn={...direct,mode:'harness',kind:'plan'};
  expect(priorPlanTarget({...harnessTurn,waiting:planId,messages:[]},actor)).toBe(planId);
  expect(priorPlanTarget({...harnessTurn,messages:call({action:'create'},{success:true,data:{id:planId}})},actor)).toBe(planId);
  const other=randomUUID();
  expect(priorPlanTarget({...direct,messages:[...direct.messages,...call({action:'execute_step',step_status:'completed',plan_id:other},
    {success:true,execution_started:false,data:{id:other}})]},actor)).toBeUndefined();
});
it.each([{status:'running'},{source:'gear'},{mode:'unknown'},{node:randomUUID()},{selected_account:randomUUID()},
  {restricted:'true'},{uncertain:'true'},{settled:'evidence_only'},{conversation_only:'true'},{user_id:randomUUID()},
  {messages:call({action:'list'},{success:true,data:{id:planId}})},{messages:[direct.messages[1]]},
  {messages:call({action:'execute_step',step_status:'completed',plan_id:planId},{success:false,data:{id:planId}})}])(
  'does not adopt a plan from ambiguous, private, or unsuccessful evidence (%#)', patch => {
    expect(priorPlanTarget({...direct,...patch},actor)).toBeUndefined();
  });
it('consults only the latest trusted action under caller RLS, not an older match', async () => {
  const q:any={}; for (const key of ['select','eq','order','limit','abortSignal']) q[key]=jest.fn(()=>q);
  q.maybeSingle=jest.fn().mockResolvedValueOnce({data:direct}).mockResolvedValueOnce({data:{...direct,messages:[]}}).mockResolvedValueOnce({error:{}});
  const from=jest.fn(()=>q); jest.mocked(assistantUserDatabase).mockReturnValue({from} as any);
  const read=()=>resolveContinuePlan(new Request('https://app.example.test'),'site','instance',actor);
  expect(await read()).toBe(planId); expect(await read()).toBeUndefined(); await expect(read()).rejects.toThrow('lookup unavailable');
  expect(q.eq.mock.calls).toEqual(expect.arrayContaining([['site_id','site'],['instance_id','instance'],['log_type','user_action'],['trusted_user_action',true]]));
  expect(q.limit).toHaveBeenCalledWith(1); expect(q.order).toHaveBeenCalledWith('created_at',{ascending:false});
});
it('pins the workflow to the original plan and runs step two without a chat turn or a replay of step one', async () => {
  const h=harness(); h.persisted.id=planId; h.persisted.steps[0].status='completed';
  h.processAssistantTurn.mockImplementation(async (context,messages) => {
    expect(context.executionOptions).toMatchObject({plan_id:planId,step_id:'step-2'});
    expect(context.callerSource).toBe('background');
    await context.customTools.find((t:any)=>t.name==='plan_result').execute({status:'completed',summary:'Finished the second step.'});
    return h.result(messages,true,'Finished the second step.');
  });
  expect(await h.run(options,'continua')).toMatchObject({plan_id:planId});
  expect(h.processAssistantTurn).toHaveBeenCalledTimes(1); expect(h.persisted.steps[1].status).toBe('completed');
  expect(h.query.eq.mock.calls).toEqual(expect.arrayContaining([['id',planId],['site_id','site'],['instance_id','instance'],['user_id','user']]));
  expect(h.redis.set).toHaveBeenCalledTimes(1); expect(h.redis.eval).toHaveBeenCalledTimes(1);
});
it('resumes the unanswered step from its checkpoint and stops again if actual input is still missing', async () => {
  const h=harness(); h.persisted.id=planId; const saved={role:'assistant',content:'Saved inventory'};
  Object.assign(h.persisted.steps[0],{status:'in_progress',result:{assistant_execution:{state:'exhausted',version:1,awaitingInput:true,resultContractVersion:2,messages:[saved]}}});
  h.context.initialMessage='continúa';
  h.processAssistantTurn.mockImplementation(async (context,messages) => {
    expect(messages).toEqual([saved,{role:'user',content:expect.stringContaining('continúa')}]);
    await context.customTools.find((t:any)=>t.name==='plan_result').execute({status:'needs_input',question:'Which region?'});
    return h.result(messages,true,'Which region?');
  });
  expect(await h.run(options,'continúa')).toMatchObject({execution_status:'needs_input',plan_id:planId});
  expect(h.completeUserMessageStep).toHaveBeenCalledWith('user-log',0,planId);
  expect(h.persisted.steps[1].status).toBe('pending');
});
it.each(['missing','managed','busy'] as const)('does not start alternative work when the pin is %s', async condition => {
  const h=harness(); h.persisted.id=planId;
  if(condition==='missing') h.maybeSingle.mockResolvedValueOnce({data:null,error:null});
  if(condition==='managed') h.resolveAssistantPlanOwnership.mockResolvedValue({state:'managed',requirementId:'q',runnable:true});
  if(condition==='busy') h.redis.set.mockResolvedValue(null);
  expect(await h.run(options,'continue')).toMatchObject({success:false});
  expect(h.processAssistantTurn).not.toHaveBeenCalled(); expect(h.updateInstancePlanCore).not.toHaveBeenCalled();
  expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
});
it('a pin cannot add plan authority to a direct, private, node or background recovery snapshot', () => {
  const execution={customTools:[],useSdkTools:false,executionMode:'harness',callerSource:'interactive',resumePlanId:planId};
  expect(parseRecoveryExecution(execution)).toEqual(execution);
  for(const patch of [{executionMode:'direct'},{callerSource:'background'},{instanceNodeId:randomUUID()},{connectorIdHint:randomUUID()},
    {resumePlanId:'not-a-plan'},{catalogUserSession:true}]) expect(()=>parseRecoveryExecution({...execution,...patch})).toThrow();
});
