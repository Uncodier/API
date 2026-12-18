import { randomUUID } from 'node:crypto';
import { loadExecutorRuntime } from '@/lib/custom-automation/test-helpers/load-executor-runtime';
import { hasSettledReport } from '../manual-step-report';
import { createAssistantStepResult } from '../step-result';
import { harness } from './helpers/plan-exhaustion-runtime';

const { AIAgentExecutor } = loadExecutorRuntime();
const report = { status:'cancelled', summary:'None of the authorized sources has the required rows.' } as const;

// Run the actual executor, including its predispatch skip and normalization of native results.
async function batch(enforceSingleTurn: boolean, history: any[] = [{role:'user',content:'Verify the inventory.'}],
  tool = createAssistantStepResult().tool) {
  const agent = new AIAgentExecutor({ provider:'openai', model:'openai/test-model' });
  const calls = [report, {...report, summary:'Another proposal in the same batch.'}].map(args => ({
    id: randomUUID(), type:'function', function:{name:'plan_result',arguments:JSON.stringify(args)},
  }));
  (agent as any).client.chat.completions.create = jest.fn(async () => ({ choices:[{message:{role:'assistant', content:'', tool_calls:calls},
    finish_reason:'tool_calls'}], usage:{prompt_tokens:10,completion_tokens:10,total_tokens:20} }));
  const result = await agent.act({ messages:history, tools:[tool], maxIterations:1, enforceSingleTurn });
  return {history,result};
}

describe('standalone report settlement', () => {
  it('an accepted cancellation followed by a nonexecuted duplicate finishes the manual run exactly once', async () => {
    const h = harness(), action = randomUUID();
    const planId = h.persisted.id = randomUUID();
    h.context.instance.user_id = 'user';
    h.cancelStandaloneExecution.mockResolvedValue('cancelled');
    h.processAssistantTurn.mockImplementationOnce(async (_ctx, messages) => ({...h.result(messages),requestedPlanId:planId}))
      .mockImplementationOnce(async (ctx, messages) => {
        const {result} = await batch(false, messages, ctx.customTools.find((t: any) => t.name === 'plan_result'));
        return { ...result, isDone:false };
      });
    await expect(h.run({ executionMode:'direct', planControlSession:true, catalogUserSession:true, callerSource:'interactive',
      userMessageLogId:action })).resolves.toMatchObject({execution_status:'cancelled', resumable:false, plan_step_id:'step-1'});
    expect(h.cancelStandaloneExecution).toHaveBeenCalledTimes(1);
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(2);
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
  });
  it.each([false,true])('honors the sole accepted report with a later nonexecuted report (single-turn=%s)', async singleTurn => {
    const {history,result} = await batch(singleTurn);
    expect(result.steps[0].toolResults?.[1]).toMatchObject({isError:true, result:{success:false,executed:false}});
    expect(hasSettledReport(history,result,report)).toBe(true);
  });

  it.each(['second acceptance','unknown outcome','missing tool message','different raw result'])('never ignores a %s as a skipped duplicate', async problem => {
    const {history,result} = await batch(true);
    const replies = result.steps[0].toolResults!;
    if (problem === 'missing tool message') result.messages.pop();
    else {
      const payload = problem === 'second acceptance' ? replies[0].result : {success:false,code:'TOOL_OUTCOME_UNKNOWN'};
      replies[1].result = payload;
      if (problem !== 'different raw result') {
        replies[1].cleanedResult = payload;
        result.messages.at(-1)!.content = JSON.stringify(payload);
      }
    }
    expect(hasSettledReport(history,result,report)).toBe(false);
  });

  it.each(['instance_history','record','webSearch'])('only an exact orphan history read failure can precede cancellation: %s', async target => {
    const id = randomUUID();
    const history = [{role:'user', content:'Review prior evidence'}, {role:'assistant',content:null,tool_calls:[{
      id,type:'function',function:{name:'tools',arguments:JSON.stringify({action:'call', name:target, args:'{}'})},
    }]}, {role:'tool',name:'tools',tool_call_id:id,content:JSON.stringify({name:target,success:false,code:'TOOL_OUTCOME_UNKNOWN'})}];
    const {result} = await batch(true,history);
    expect(hasSettledReport(history,result,report,true)).toBe(target === 'instance_history');
    expect(hasSettledReport(history,result,report)).toBe(false);
  });
});