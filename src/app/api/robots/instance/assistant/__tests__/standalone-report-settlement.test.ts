import { randomUUID } from 'node:crypto';
import { loadExecutorRuntime } from '@/lib/custom-automation/test-helpers/load-executor-runtime';
import { hasSettledReport } from '../manual-step-report';
import { createAssistantStepResult } from '../step-result';
import type { AssistantExecutionBoundary } from '@/lib/services/robot-instance/assistant-execution-boundary';
import { cancellationFixture } from './helpers/plan-exhaustion-runtime';

jest.mock('../workspace-tools', () => ({ createAssistantWorkspaceTools:() => [] }));

const { AIAgentExecutor } = loadExecutorRuntime();
const report = { status:'paused', summary:'None of the checked sources has the required rows.' } as const;

// Run the actual executor, including its predispatch skip and normalization of native results.
async function batch(enforceSingleTurn: boolean, history: any[] = [{role:'user',content:'Verify the inventory.'}],
  tool = createAssistantStepResult().tool, executionBoundary?: AssistantExecutionBoundary, first: {status:string;summary:string} = report) {
  const agent = new AIAgentExecutor({ provider:'openai', model:'openai/test-model' });
  const calls = [first, {...first, summary:'Another proposal in the same batch.'}].map(args => ({
    id: randomUUID(), type:'function', function:{name:'plan_result',arguments:JSON.stringify(args)},
  }));
  (agent as any).client.chat.completions.create = jest.fn(async () => ({ choices:[{message:{role:'assistant', content:'', tool_calls:calls},
    finish_reason:'tool_calls'}], usage:{prompt_tokens:10,completion_tokens:10,total_tokens:20} }));
  const result = await agent.act({ messages:history, tools:[tool], maxIterations:1, enforceSingleTurn, executionBoundary });
  return {history,result};
}

describe('standalone report settlement', () => {
  it('a nonexecuted duplicate prevents the manual host from settling a cancellation', async () => {
    const f = cancellationFixture(false);
    f.actor.executor.mockImplementation(async (messages, _instance, opts) => {
      const tool = opts.custom_tools.find((t: any) => t.name === 'plan_result');
      const {result} = await batch(true, messages, tool, opts.executionBoundary, {status:'cancelled',summary:f.detail});
      expect(result.steps[0].toolResults?.[1]).toMatchObject({isError:true, result:{executed:false}});
      return { ...result, isDone:false };
    });
    await expect(f.run()).resolves.toMatchObject({executionStatus:'cancellation_paused', messages:[]});
    expect(f.rpc).not.toHaveBeenCalled();
    expect(JSON.stringify(f.h.updateInstancePlanCore.mock.calls)).not.toContain(f.detail);
    expect(f.h.processAssistantTurn).toHaveBeenCalledTimes(1);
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

  it.each(['instance_history','record','webSearch'])('only an exact orphan history read failure can precede an ordinary settled report: %s', async target => {
    const id = randomUUID();
    const history = [{role:'user', content:'Review prior evidence'}, {role:'assistant',content:null,tool_calls:[{
      id,type:'function',function:{name:'tools',arguments:JSON.stringify({action:'call', name:target, args:'{}'})},
    }]}, {role:'tool',name:'tools',tool_call_id:id,content:JSON.stringify({name:target,success:false,code:'TOOL_OUTCOME_UNKNOWN'})}];
    const {result} = await batch(true,history);
    expect(hasSettledReport(history,result,report,true)).toBe(target === 'instance_history');
    expect(hasSettledReport(history,result,report)).toBe(false);
  });
});