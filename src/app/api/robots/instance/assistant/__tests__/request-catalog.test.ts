import {randomUUID} from 'node:crypto';
import {RequestCatalog} from '../request-catalog';
import type {RoutedTool} from '@/app/api/agents/tools/router/assistantProtocol';

function catalog(pinned=false) {
  const execute=jest.fn(async()=>({success:true}));
  const base={parameters:{},description:'fixture',execute};
  const tools:RoutedTool[]=[
    {...base,name:'tools',requestLocal:args=>args.name==='resource'?'target':undefined},
    {...base,name:'file',requestOperation:()=> 'independent-write'},
    {...base,name:'send'},
  ];
  const host=new RequestCatalog(tools,()=>undefined,()=>{},pinned);
  const call=(name:string)=>({name,args:{action:'call',name:'resource'},id:randomUUID()});
  return {host,execute,call};
}

it('keeps denied arguments local without disabling a separately guarded native write',async()=>{
  const {host,execute,call}=catalog();
  expect(host.delegatedCall(call('tools'))).toBe(true);
  expect(host.liveOnly()).toBe(true);
  expect(host.needsVerification()).toBe(false);
  expect(await host.dispatch(call('file'),execute)).toEqual({success:true});
  expect(await host.dispatch(call('send'),execute)).toMatchObject({code:'PRIVATE_DOCUMENT'});
  host.restrictResult();
  expect(await host.dispatch(call('file'),execute)).toMatchObject({code:'PRIVATE_DOCUMENT'});
  expect(execute).toHaveBeenCalledTimes(1);
});

it.each(['pinned','mixed','late','selected','arguments','first'])('limits private transitions to a sole fresh host operation: %s',async mode=>{
  const {host,call}=catalog(mode==='pinned');
  const tool=host.privateFollowupTool();
  if (mode==='late') host.finishBatch();
  if (mode==='selected') host.delegatedCall(call('tools'));
  host.observeBatch({tool_calls:mode==='mixed'?[{},{}]:[{}]});
  const result=await tool.execute(mode==='arguments'?{source_id:randomUUID()}:{});
  expect(result.success).toBe(mode==='first');
  expect(host.requestedFollowup()).toBe(mode==='first');
  expect(host.settled()).toBe(mode==='first');
  if (mode==='first') {
    expect(host.liveOnly()).toBe(true);
    expect(await tool.execute({})).toMatchObject({executed:false});
  }
});