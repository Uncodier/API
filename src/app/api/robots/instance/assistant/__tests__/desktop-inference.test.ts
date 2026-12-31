import { randomBytes, randomUUID } from 'node:crypto';
import { AIAgentExecutor } from '@/lib/custom-automation/ai-agent-executor';
import { chargeOpenRouterUsage } from '@/lib/services/billing/openrouter-usage-billing';
import { desktopTools, parseProposal } from '../desktop/tools';

jest.mock('@/lib/services/billing/openrouter-usage-billing',()=>({chargeOpenRouterUsage:jest.fn()}));
afterEach(()=>jest.restoreAllMocks());

it('settles each generation once and hands off before server tool execution or shared tool logs',async()=>{
  jest.spyOn(globalThis,'fetch').mockRejectedValue(Error('Unexpected network'));
  const agent=new AIAgentExecutor({model:'vendor/context-fixture',apiKey:randomBytes(24).toString('hex')});
  const first=randomUUID(),second=randomUUID(),siteId=randomUUID(),id=randomUUID();
  const args={files:[{path:'sample.txt'}]};
  const usage={prompt_tokens:30,completion_tokens:5,total_tokens:35};
  const create=jest.fn().mockResolvedValueOnce({id:first,usage,choices:[{finish_reason:'tool_calls',message:{role:'assistant',
    tool_calls:[{id,type:'function',function:{name:'read_files',arguments:JSON.stringify(args)}}]}}]})
    .mockResolvedValueOnce({id:second,usage,choices:[{finish_reason:'stop',message:{role:'assistant',content:'Done'}}]});
  (agent as any).client.chat.completions.create=create;
  const execute=jest.fn(),onStep=jest.fn();
  const options={siteId,tools:desktopTools.map(tool=>({...tool,execute})),desktopHandoff:true as const,enforceSingleTurn:true,onStep};
  const result=await agent.act({...options,messages:[{role:'user',content:'Read sample.txt'}]});
  expect(parseProposal(result.messages)).toEqual({call:id,name:'read_files',args});
  expect(chargeOpenRouterUsage).toHaveBeenCalledTimes(1);
  expect(onStep).not.toHaveBeenCalled();
  await agent.act({...options,messages:[...result.messages,{role:'tool',tool_call_id:id,content:'sample'}]});
  expect(create).toHaveBeenCalledTimes(2);
  expect(jest.mocked(chargeOpenRouterUsage).mock.calls.map(([input])=>input.generationId)).toEqual([first,second]);
  expect(onStep).toHaveBeenCalledTimes(1);
  expect(execute).not.toHaveBeenCalled();
});