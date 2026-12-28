import { supabaseAdmin } from '@/lib/database/supabase-client';
import { sharedInstanceLog } from '@/lib/connectors/instance-log-projection';
import { InstanceContextManager } from '../InstanceContextManager';
import { buildInterruptedRecoveryContext, summarizeRecoveryTool } from '../assistant-recovery-context';
import { protectConnectorCheckpoint } from '../connector-recovery-checkpoint';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn() } }));
jest.mock('../instance-context-inference', () => ({}));

const observedAt = '2026-12-01T00:00:00Z';
const stale = 'obsolete procedures: delegate this entire task';
const args = { action:'get', skill_name:'makinari-canvas' };
const output = { content:stale, connector_capabilities:{capabilities:[]} };
const lookup = { id:'lookup', created_at:observedAt, log_type:'tool_call', tool_name:'skill_lookup',
  message:'skill_lookup: action=get', tool_args:args, tool_result:{success:true,output} };
const retired = { ...lookup, id:'retired', tool_name:'tools', message:'tools: action=call, name=canvas, args={}',
  tool_args:{action:'call', name:'canvas',args:'{}'},tool_result:{output:{name:'canvas',result:{status:'requested'}}} };

it('reopens the old conversation with user intent and independent receipts but no stale procedures',async()=>{
  const rows = [
    {id:'request',created_at:observedAt,log_type:'user_action',message:'Keep the explanations above the video.'},
    lookup,retired,
    {...lookup,id:'other',tool_args:JSON.stringify({action:'get',skill_name:'another-skill'}),tool_result:JSON.stringify(output)},
    {...lookup,id:'search',tool_args:{action:'search'},tool_result:{skills:[{description:stale}]}},
    {...lookup,id:'receipt',tool_name:'tools',message:'Record updated',tool_args:{action:'call',name:'record'},
      tool_result:{output:{name:'record',result:{receipt:'verified-update'}}}},
  ];
  (supabaseAdmin.from as jest.Mock).mockImplementation((table:string)=>{
    const query = {select:()=>query,eq:()=>query,in:()=>query,order:()=>query,
      maybeSingle:async()=>({data:null}),limit:async()=>({data:rows.slice().reverse()})};
    if(!['instance_context_state','instance_logs'].includes(table))throw Error('Unexpected read');
    return query;
  });
  const history = await new InstanceContextManager('instance','site').buildHistory('Repeat that edit','azure','gpt-4o');
  for(const item of ['Keep the explanations above','makinari-canvas','another-skill','verified-update','Retired tool']) {
    expect(history).toContain(item);
  }
  expect(history).not.toContain(stale);
  expect(history).not.toContain('name=canvas');
  expect(history).not.toContain('requested');
  expect(sharedInstanceLog(lookup,'insert')).toEqual(lookup);
  expect(lookup.tool_result.output.content).toBe(stale);
});

it('projects observations on capture and again on recovery from older snapshots',()=>{
  const old = {name:'skill_lookup',args:JSON.stringify(args),result:JSON.stringify(output),observedAt,outcome:'returned' as const};
  const observation = summarizeRecoveryTool(old);
  expect(observation.args).toContain('makinari-canvas');
  expect(observation.result).toBeUndefined();
  const recovery = buildInterruptedRecoveryContext([old,observation],[lookup,retired]);
  expect(recovery).toContain('makinari-canvas');
  expect(recovery).not.toContain(stale);
  expect(recovery).not.toContain('name=canvas');
});

it('keeps call pairing and unrelated results on repeated detached checkpoint projection',()=>{
  const calls = [lookup,retired,{...lookup,id:'record',tool_name:'tools',tool_args:{action:'call',name:'record'}}];
  const checkpoint = {messages:[{role:'assistant',tool_calls:calls.map(row=>({id:row.id,
    function:{name:row.tool_name,arguments:JSON.stringify(row.tool_args)}}))},
    ...calls.map(row=>({role:'tool',tool_call_id:row.id,name:row.tool_name,
      content:row.id==='record'?'verified-update':JSON.stringify(row.tool_result.output)}))]};
  const current = structuredClone(checkpoint);
  expect(protectConnectorCheckpoint(checkpoint,true)).toBe(false);
  const projected = JSON.stringify(checkpoint);
  expect(projected).not.toContain(stale);
  expect(projected).not.toContain('requested');
  expect(projected).toContain('verified-update');
  expect(projected).toContain('makinari-canvas');
  expect(checkpoint.messages[1]).toMatchObject({role:'tool',tool_call_id:'lookup'});
  expect(protectConnectorCheckpoint(checkpoint,true)).toBe(false);
  expect(JSON.stringify(checkpoint)).toBe(projected);
  expect(JSON.stringify(current)).toContain(stale);
});

it('retains uncertain-effect evidence when removing an obsolete procedure',()=>{
  const checkpoint = {messages:[{role:'assistant',tool_calls:[{id:'old',function:{name:'tools',arguments:JSON.stringify(retired.tool_args)}}]},
    {role:'tool',tool_call_id:'old',content:JSON.stringify({code:'TOOL_OUTCOME_UNKNOWN',message:stale})}]};
  expect(protectConnectorCheckpoint(checkpoint,true)).toBe(true);
  expect(JSON.stringify(checkpoint)).not.toContain(stale);
  expect(JSON.stringify(checkpoint)).toContain('TOOL_OUTCOME_UNKNOWN');
  expect(protectConnectorCheckpoint(checkpoint,true)).toBe(true);
});

it('keeps connector projection stricter than a public lookup reference',()=>{
  const privateRow = {...lookup,tool_result:{output:{connector_capabilities:{capabilities:[{label:stale}]}}}};
  const result = sharedInstanceLog(privateRow);
  expect(result.tool_args).toMatchObject({private_arguments:true});
  expect(JSON.stringify(result)).not.toContain('makinari-canvas');
  expect(JSON.stringify(result)).not.toContain(stale);
});