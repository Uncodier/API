import { randomUUID } from 'node:crypto';
import { parseRecoveryExecution } from '@/lib/services/robot-instance/assistant-recovery-schema';
import { harness } from './helpers/plan-exhaustion-runtime';

const planId = randomUUID();
// A prior deployment may already have admitted a workflow with its immutable input pin.
const options = { executionMode:'harness' as const, callerSource:'interactive' as const, resumePlanId:planId, userMessageLogId:'user-log' };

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
  expect(h.redis.set).toHaveBeenCalledTimes(1);
  expect(h.redis.eval.mock.calls.map(([lua]) => lua.includes('EXPIRE'))).toEqual([true, false]);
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
