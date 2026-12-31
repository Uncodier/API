import {randomBytes} from 'node:crypto';
import {AIAgentExecutor} from '@/lib/custom-automation/ai-agent-executor';
import {resolveAssistantHistoryModel} from '@/app/api/robots/instance/assistant/history-model';
import {askLevels} from '../ask-brain';

// Keep SDK serialization and the actual executor; no platform key, billing
// site, telemetry or network. Capture only the JSON body, never headers.
jest.mock('@/lib/status/text-execution-observation',()=>({
  observeCompletedTextRequest:(_model:string,run:()=>Promise<any>)=>run(),
}));
afterEach(()=>jest.restoreAllMocks());

it.each(askLevels)('serializes the requested %s effort on a compatible model only',async reasoningEffort=>{
  const bodies:any[]=[];
  jest.spyOn(globalThis,'fetch').mockImplementation(async(_input,init)=>{
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({id:'offline',choices:[{finish_reason:'stop',message:{role:'assistant',content:'Done'}}]}),
      {status:200,headers:{'Content-Type':'application/json'}});
  });
  const selected = resolveAssistantHistoryModel('instance-assistant', reasoningEffort).model;
  for(const model of [selected,'openai/gpt-4o']){
    const executor=new AIAgentExecutor({model,apiKey:randomBytes(24).toString('hex')});
    await executor.act({prompt:'Example',tools:[],reasoningEffort,maxIterations:1});
  }
  expect(bodies).toHaveLength(2);
  const index = askLevels.indexOf(reasoningEffort);
  expect(bodies[0].model).toBe(index < 5 ? 'openai/gpt-6.2-sol' : 'openai/gpt-6.3-astra');
  expect(bodies[0].reasoning).toEqual({effort:['low','medium','high','xhigh','max'][index % 5]});
  expect(bodies[1]).not.toHaveProperty('reasoning');
});