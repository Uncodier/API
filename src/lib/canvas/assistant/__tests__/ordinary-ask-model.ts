import { start } from 'workflow/api';
import { randomUUID } from 'node:crypto';
import { ModelTransport } from '@/lib/custom-automation/executor/model-transport';
import { createOpenRouterClient } from '@/lib/services/ai/openrouter';
import { chargeOpenRouterUsage } from '@/lib/services/billing/openrouter-usage-billing';
import { AIAgentExecutor } from '@/lib/custom-automation/ai-agent-executor';

// Observe both the real executor and its outbound transport, independently of
// labels and IDs reported by the tool. Snapshots must precede transcript mutation.
export function observeDispatches(provider:jest.Mock) {
  const roots = jest.spyOn(AIAgentExecutor.prototype,'act');
  const transport = jest.spyOn(ModelTransport.prototype as any,'requestTurn');
  const snapshots:any[][]=[];
  const dispatch = jest.fn(async(payload:any) => {
    snapshots.push(structuredClone(payload.messages));
    return provider(payload);
  });
  jest.mocked(createOpenRouterClient).mockReturnValue({chat:{completions:{create:dispatch}}} as any);
  function verify(expectedDownloads:{url:string;method:string;range:string}[] = []) {
    if (roots.mock.calls.length!==1 || snapshots.length!==transport.mock.calls.length ||
      transport.mock.contexts.some(owner=>owner!==roots.mock.contexts[0])) throw Error('Unaccounted inference');
    expect(snapshots.length).toBeGreaterThan(0);
    for (let i=1;i<snapshots.length;i++) {
      const previous=snapshots[i-1], current=snapshots[i];
      expect(current.slice(0,previous.length)).toEqual(previous);
      const additions=current.slice(previous.length);
      expect(additions.map(m=>m.role)).toEqual(['assistant','tool']);
      expect(additions[0].tool_calls[0].id).toBe(additions[1].tool_call_id);
    }
    expect(jest.mocked(globalThis.fetch).mock.calls.map(([target,init])=>({
      url:String(target),method:init?.method,range:new Headers(init?.headers).get('Range'),
    }))).toEqual(expectedDownloads);
    expect(chargeOpenRouterUsage).toHaveBeenCalledTimes(snapshots.length);
  }
  return {verify,dispatch};
}

export function assistantModel(provider:jest.Mock,title:string,write: boolean, beforeAnswer?: () => void) {
  const steps:string[]=[];
  provider.mockImplementation(async ({messages,tools})=>{
    const offered=tools.map((t:any)=>t.function.name);
    const previous=messages.at(-1), output=previous.role==='tool'?JSON.parse(previous.content).result?.output:undefined;
    const call=(name:string,args:unknown)=>{
      if (!offered.includes('tools')) throw Error(`Missing private operation: ${name}`);
      steps.push(name);
      return {id:`case${steps.length}`,choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[{id:`call${steps.length}`,type:'function',function:{name:'tools',arguments:JSON.stringify({action:'call',name,args:JSON.stringify(args)})}}]}}]};
    };
    switch (steps.length) {
      case 0: return call('resolve_canvas_by_title',{title});
      case 1: return call('read_canvas',{canvas_id:output.canvas_id,version:output.head_version});
      case 2: return call('read_canvas_media_references',{canvas_id:output.canvas_id,version:output.version,layer_id:output.html.match(/data-layer-id="([^"]+)"/)[1]});
      case 3: {
        const line=output.items[0];
        if (!write) {beforeAnswer?.();steps.push('answer');return {id:'read-answer',choices:[{finish_reason:'stop',message:{role:'assistant',content:`The clip says: ${line.text}`}}]};}
        const page=JSON.parse(messages.filter((m:any)=>m.role==='tool')[1].content).result.output;
        const caption=`<div class="cv-layer cv-text" data-layer-id="caption" data-in="${line.timeline_from_ms}" data-out="${line.timeline_to_ms}">${line.text}</div>`;
        return call('write_on_canvas',{action:'patch',canvas_id:page.canvas_id,expected_version:page.version,changes:[{old_text:'</main>',new_text:caption+'</main>'}]});
      }
      case 4: steps.push('answer');return {id:'write-answer',choices:[{finish_reason:'stop',message:{role:'assistant',content:'Edit verified.'}}]};
      default: throw Error('Unexpected private model replay');
    }
  });
  return steps;
}

export function nativeBatch(...calls:[string,object][]) {
  return {choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:calls.map(([name,args])=>({
    id:randomUUID(),type:'function',function:{name:'tools',arguments:JSON.stringify({action:'call',name,args:JSON.stringify(args)})},
  }))}}]};
}

export function assertStandby(instanceId:string,siteId:string,actor:string,actionId:string) {
  expect(start).toHaveBeenCalledTimes(1);
  const args = jest.mocked(start).mock.calls[0][1];
  expect(args).toEqual([instanceId, '', siteId, actor, [], false, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, {userMessageLogId:actionId,requestDeadline:expect.any(Number)}]);
}
