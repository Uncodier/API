import { createHash,randomBytes,randomUUID } from 'node:crypto';
import { createNativeCanvasTools,nativeCanvasCatalog } from '../native';
import { parseAskCanvasHint } from '../ask-hint';
import { fail } from '../contract';
import { withToolInvocation } from '@/lib/services/tool-invocation';
import type { ScreenStore } from '../store';
import { renderCanvasStage } from '../../../cloud-files/inspect-renderer';
jest.mock('../../../cloud-files/inspect-renderer',()=>({renderCanvasStage:jest.fn()}));
const actor=randomUUID(),site=randomUUID(),instance=randomUUID(),action=randomUUID(),id=randomUUID(),other=randomUUID(),asset=randomUUID();
const proof=randomBytes(32).toString('hex'),hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const html=`<main class="cv-stage" data-cv-runtime="1" data-width="640" data-height="480" data-duration-ms="5000"><div class="cv-layer cv-video" data-layer-id="clip"><video data-asset-id="${asset}"></video></div><b>Title</b></main>`;
const s={siteId:site,instanceId:instance,actorId:actor,actionId:action,ownerProof:proof};
const hint=(read_only=false)=>parseAskCanvasHint({canvas_id:id,version:1,read_only,selection:[{kind:'layer',id:'clip'}]});
const patch={action:'patch',canvas_id:id,expected_version:1,changes:[{old_text:'Title',new_text:'Updated'}]};
const saved={saved:true,changed:true,canvas_id:id,version:2,editor_path:`/canvas/${id}?version=2`};
const rawEvidence={status:'ready',coverage:[{from_ms:0,to_ms:10}],items:[{id:randomUUID(),kind:'transcript',text:'Speech',source_from_ms:12,source_to_ms:22,timeline_from_ms:0,timeline_to_ms:10,private_url:'do-not-forward'}],next_cursor:null,object_key:'do-not-forward'};
const snap=(version:number,head_version:number)=>{const source=version===1?html:html.replace('Title','Updated');return {canvas_id:id,version,head_version,html:source,sha256:hash(source),bytes:Buffer.byteLength(source),runtime_version:'1',duration_ms:5000,archived_at:null,permissions:{update:true}};};
function open(context=undefined as ReturnType<typeof hint>,message='Edit Deck'){
  const state={actor_id:actor,site_id:site,instance_id:instance,action_id:action,assets:true,media:true};
  const found={canvas_id:id,title:'Deck',head_version:1},titles=[found],caps={update:true,insert:true};let head=1;
  const listing={items:[found],permissions:caps,next_cursor:null as null|{id:string;updated_at:string}};
  const visible=jest.fn(async()=>true),verify=jest.fn(async()=>{}),attest=jest.fn(async()=>true),write=jest.fn<unknown,[]>().mockImplementation(()=>{head=2;return saved;});
  const journal=jest.fn<unknown,[]>().mockReturnValue(saved);
  const rpc=jest.fn(async(name:string,a:any)=>{switch(name){case 'inspect_native_canvas':return state;
    case 'canvas_collection':return listing;case 'native_canvas_title':return titles.filter(t=>t.title.toLowerCase()===a.p_title.toLowerCase());
    case 'canvas_asset_catalog':return {items:[],next:null,can_upload:true};
    case 'canvas_snapshot':if(a.p_canvas_id!==id || (a.p_version && a.p_version>head))fail('not_found');return snap(a.p_version??head,head);
    case 'canvas_media_references':return rawEvidence;case 'write_native_canvas':return write();case 'canvas_operation':return journal();default:throw Error('Unexpected call.');}});
  const store:ScreenStore={actor,rpc,verify,visibleCanvases:visible,attestBindings:attest,assets:async()=>[]};
  const catalog=nativeCanvasCatalog(store,{...s,context,message},new AbortController().signal);
  const names=async()=>(await catalog.inspect()).map(t=>t.name);
  const get=async(name:string)=>{const t=(await catalog.inspect()).find(t=>t.name===name);if(!t)throw Error('Tool unavailable: '+name);return t;};
  const call=async(name:string,a:any={})=>(await get(name)).execute(a);
  return {catalog,names,get,call,state,rpc,write,journal,titles,listing,caps,visible,verify,attest,store,setHead:(n:number)=>{head=n;}};
}
describe('private Canvas composition previews',()=>{
  const frame={canvas_id:id,version:1,second:2.5};
  beforeEach(()=>{
    jest.mocked(renderCanvasStage).mockReset().mockResolvedValue(Buffer.from([255,216,255,217]));
  });
  it('offers previews by default for editable and read-only canvases',async()=>{
    for(const readOnly of [true,false])expect(await open(hint(readOnly)).names()).toContain('preview_canvas');
  });
  it('distinguishes an unloaded source from a mismatched revision without selecting or rendering it',async()=>{
    const h=open(), target={canvas_id:id,version:1};
    await h.call('list_canvases');
    for(const [name,args] of [['inspect_canvas_composition',target],['preview_canvas',frame],
      ['preview_canvas_storyboard',{...target,seconds:[0,2]}]] as const){
      expect(await h.call(name,args)).toMatchObject({ok:false,error:{code:'canvas_review_read_required'}});
    }
    expect(h.rpc.mock.calls.some(([name])=>name==='canvas_snapshot')).toBe(false);
    expect(h.catalog.hasPreview()).toBe(false);
    expect(await h.call('inspect_canvas_composition',{html})).toMatchObject({ok:true,output:{draft:true}});
    await h.call('read_canvas',target);
    for(const mismatch of [{...target,version:2},{...target,canvas_id:other}]){
      expect(await h.call('inspect_canvas_composition',mismatch)).toMatchObject({ok:false,error:{code:'stale_selection'}});
    }
    expect(h.write).not.toHaveBeenCalled();
    expect(renderCanvasStage).not.toHaveBeenCalled();
  });
  it('does not let a same-batch writer discard a pending sheet or consume the save',async()=>{
    const h=open(hint());await h.call('read_canvas',{canvas_id:id});
    const writer=await h.get('write_on_canvas');
    await h.call('preview_canvas_storyboard',{canvas_id:id,version:1,seconds:[0,2],changes:patch.changes});
    expect(await writer.execute(patch)).toMatchObject({ok:false,error:{code:'preview_pending'}});
    expect(h.write).not.toHaveBeenCalled();expect(h.catalog.hasPreview()).toBe(true);
    await h.catalog.mediaSample();
    expect(await writer.execute(patch)).toMatchObject({ok:true,output:saved});
  });
  it('inspects and samples the same draft; stills and sheets share a budget, structural review does not',async()=>{
    const h=open(hint()),args={canvas_id:id,version:1,seconds:[0,1.5,4.999],changes:patch.changes};
    await h.call('read_canvas',{canvas_id:id});
    for(let i=0;i<4;i++)expect(await h.call('inspect_canvas_composition',args)).toMatchObject({ok:true,output:{draft:true,layers:{video:1}}});
    expect(renderCanvasStage).not.toHaveBeenCalled();
    expect(await h.call('preview_canvas_storyboard',args)).toMatchObject({ok:true,output:{status:'requested',seconds:args.seconds}});
    expect(await h.catalog.mediaSample()).toMatchObject({preview:{seconds:args.seconds}});
    expect(renderCanvasStage).toHaveBeenCalledTimes(1);
    for(let n=0;n<2;n++){
      expect(await h.call('preview_canvas',frame)).toMatchObject({ok:true});h.catalog.discardPreview();
    }
    expect(await h.call('preview_canvas_storyboard',args)).toMatchObject({ok:false,error:{code:'quota_exceeded'}});
    expect(h.write).not.toHaveBeenCalled();
  });
  it('never exposes brand resources without Assets and fences a retained handler after revocation',async()=>{
    const h=open(hint()),tool=await h.get('get_brand_kit');
    h.state.assets=false;
    expect(await h.names()).not.toContain('get_brand_kit');
    expect(await tool.execute({})).toMatchObject({ok:false,error:{code:'forbidden'}});
    expect(h.rpc.mock.calls.some(([name])=>name==='canvas_asset_catalog')).toBe(false);
  });
  it('preparation appears only after discovery on an editable target and is a distinct library effect',async()=>{
    for(const readOnly of [false,true]){
      const h=open(hint(readOnly));
      h.store.designTokens=async()=>({modules:true,primary_font:'Inter'});
      const prepare=jest.fn();
      h.store.brandStorage={rows:async()=>[],eligible:()=>false,prepare};
      expect(await h.names()).not.toContain('prepare_canvas_asset');
      await h.call('get_brand_kit');
      expect((await h.names()).includes('prepare_canvas_asset')).toBe(!readOnly);
      if(readOnly)continue;
      const tool=await h.get('prepare_canvas_asset');
      expect(tool.effect).toBe('write');expect(tool.requestOperation?.({})).toBe('asset');
      const compiled=await h.call('canvas_component_library',{recipe:'message',label:'Sample'});
      expect(compiled.output.html).toContain('Inter,sans-serif');
      h.state.assets=false;
      expect(await tool.execute({resource:'module:leads',operation:'copy_to_private_canvas_library'})).toMatchObject({ok:false});
      expect(prepare).not.toHaveBeenCalled();expect(h.write).not.toHaveBeenCalled();
    }
  });
  it('requires the original before a draft, never saves or returns pixels, and renders only once at inference',async()=>{
    const h=open(hint()),draft={...frame,changes:patch.changes};
    expect(await h.call('preview_canvas',draft)).toMatchObject({ok:false});
    await h.call('read_canvas',{canvas_id:id});
    const res=await h.call('preview_canvas',draft);
    expect(res).toMatchObject({ok:true,output:{status:'requested',draft:true,timeline_ms:2500,media_placeholders:true}});
    expect(JSON.stringify(res)).not.toMatch(/Updated|jpeg|base64|<div/);
    expect(renderCanvasStage).not.toHaveBeenCalled();
    expect(await h.catalog.mediaSample()).toMatchObject({timeline_ms:2500,preview:{draft:true,version:1}});
    expect(renderCanvasStage).toHaveBeenCalledWith(expect.stringContaining('Updated'),1440,1080,expect.anything(),expect.any(Array));
    expect(h.catalog.hasMediaSample()).toBe(false);expect(h.write).not.toHaveBeenCalled();
    expect(await h.call('write_on_canvas',patch)).toMatchObject({ok:true,output:saved});
    expect(await h.call('preview_canvas',{...frame,version:2})).toMatchObject({ok:true,output:{draft:false}});
  });
  it('pins the saved frame, disallows drafts on read-only targets and rechecks access after rendering',async()=>{
    const h=open(hint(true));
    for(const a of [{...frame,canvas_id:other},{...frame,second:5},{...frame,version:2},{...frame,html},{html,second:0}]){
      expect(await h.call('preview_canvas',a)).toMatchObject({ok:false});
    }
    expect(await h.call('preview_canvas',frame)).toMatchObject({ok:true});
    jest.mocked(renderCanvasStage).mockImplementationOnce(async()=>{h.state.actor_id=other;return Buffer.alloc(4);});
    await expect(h.catalog.mediaSample()).rejects.toThrow('access');
    expect(h.catalog.hasMediaSample()).toBe(false);
  });
  it('allows a new unsaved layout only with insert capability and enforces a per-turn budget',async()=>{
    const h=open();const args={html,second:0};
    h.caps.insert=false;expect(await h.names()).not.toContain('preview_canvas');h.caps.insert=true;
    for(let i=0;i<3;i++){
      expect(await h.call('preview_canvas',args)).toMatchObject({ok:true});
      h.catalog.discardPreview();
    }
    expect(await h.call('preview_canvas',args)).toMatchObject({ok:false,error:{code:'quota_exceeded'}});
    expect(h.write).not.toHaveBeenCalled();
  });
});
it('rejects unrenderable CSS before dispatch and permits a corrected save on the same revision',async()=>{
  const h=open(hint());
  await h.call('read_canvas',{canvas_id:id});
  const writer=await h.get('write_on_canvas');
  const invalid='<style>.cv-text{color:white;font:600 176px Arial;animation:rise 1s}@keyframes rise{from{opacity:0}}</style>';
  for(const edit of [{action:'replace',canvas_id:id,expected_version:1,html:invalid+html},
    {...patch,changes:[{old_text:'Title',new_text:invalid}]}]) {
    expect(await writer.execute(edit)).toMatchObject({ok:false,error:{code:'unsupported_canvas_style'}});
  }
  expect(h.write).not.toHaveBeenCalled();
  expect(await writer.execute(patch)).toEqual({ok:true,output:saved});
  expect(h.write).toHaveBeenCalledTimes(1);
});
it('rejects API keys, absent delegation and actor substitution before returning tools',async()=>{
  await expect(createNativeCanvasTools(new Request('https://example.invalid'),s)).rejects.toMatchObject({code:'unauthorized'});
  await expect(createNativeCanvasTools(new Request('https://example.invalid',{headers:{'x-api-key':randomBytes(32).toString('hex')}}),s)).rejects.toMatchObject({code:'unauthorized'});
  expect(()=>nativeCanvasCatalog({...open().store,actor:other},s,new AbortController().signal)).toThrow();
});
it('uses strict bounded discovery, not guessed identifiers, title fragments, or the first of multiple active matches',async()=>{
  const h=open();expect(await h.names()).not.toContain('read_canvas_media_references');
  expect(await h.call('read_canvas',{canvas_id:id})).toMatchObject({ok:false,error:{code:'not_found'}});
  expect(await h.call('list_canvases',{limit:101})).toMatchObject({ok:false});await h.call('list_canvases',{query:'De'});
  await h.call('read_canvas',{canvas_id:id});expect(await h.call('write_on_canvas',patch)).toMatchObject({ok:false,error:{code:'canvas_selection_required'}});
  h.titles.push({canvas_id:other,title:'Deck',head_version:4});expect(await h.call('resolve_canvas_by_title',{title:'Deck'})).toMatchObject({output:{status:'ambiguous'}});
  expect(await h.call('write_on_canvas',patch)).toMatchObject({ok:false});h.titles.pop();
  expect(await h.call('resolve_canvas_by_title',{title:'Deck'})).toMatchObject({output:{status:'resolved',canvas_id:id}});
  h.titles.push({canvas_id:other,title:'Deck',head_version:1});expect(await h.call('write_on_canvas',patch)).toMatchObject({ok:false,error:{code:'stale_selection'}});
  expect(h.write).not.toHaveBeenCalled();h.visible.mockResolvedValue(false);await expect(h.catalog.inspect()).rejects.toMatchObject({code:'forbidden'});
});
it.each(['Edit Deck','Edit “DECK”','Edit the Canvas «Deck»','Add "Title" to Deck','Edit the one we discussed'])('accepts fresh exact resolution without matching prose: %s',async message=>{
  const h=open(undefined,message);
  await h.call('resolve_canvas_by_title',{title:'deck'});
  await h.call('read_canvas',{canvas_id:id});
  expect(await h.call('write_on_canvas',patch)).toEqual({ok:true,output:saved});
  expect(h.rpc).toHaveBeenCalledWith('write_native_canvas',expect.objectContaining({p_exact_title:'Deck'}));
});
it('uses the only active result after reading it, never an incomplete or changed collection',async()=>{
  const h=open(undefined,'Edit my only Canvas');
  await h.call('list_canvases');
  expect(await h.call('write_on_canvas',patch)).toMatchObject({ok:false});
  await h.call('read_canvas',{canvas_id:id});
  expect(await h.call('write_on_canvas',patch)).toEqual({ok:true,output:saved});
  for(const mode of ['search','cursor','next','multiple','added','rename','failed resolution','missing'] as const){
    const f=open();const cursor={id:other,updated_at:new Date().toISOString()};
    const second={canvas_id:other,title:'Deck v2',head_version:2};
    if(mode==='next')f.listing.next_cursor=cursor;
    if(mode==='multiple')f.listing.items.push(second);
    await f.call('list_canvases',mode==='cursor'?{cursor}:mode==='search'?{query:'De'}:{});
    await f.call('read_canvas',{canvas_id:id});
    if(mode==='added')f.listing.items.push(second);
    if(mode==='rename')f.titles[0]={...f.titles[0],title:'Renamed'};
    if(mode==='missing')f.titles.splice(0);
    if(mode==='failed resolution')expect(await f.call('resolve_canvas_by_title',{title:'Deck v2'})).toMatchObject({ok:false});
    const unresolved=['search','cursor','next','multiple'].includes(mode);
    expect(await f.call('write_on_canvas',patch)).toMatchObject({ok:false,error:{code:unresolved?'canvas_selection_required':'stale_selection'}});
    expect(f.write).not.toHaveBeenCalled();
  }
});

it('does not turn a different target, revision or changed head into a missing selection',async()=>{
  const h=open();
  h.listing.items.push({canvas_id:other,title:'Other deck',head_version:1});
  expect(await h.call('list_canvases')).toMatchObject({output:{edit_guidance:expect.stringContaining('resolve_canvas_by_title')}});
  await h.call('read_canvas',{canvas_id:id,version:1});
  for(const edit of [{...patch,canvas_id:other},{...patch,expected_version:2}]) {
    expect(await h.call('write_on_canvas',edit)).toMatchObject({ok:false,error:{code:'stale_selection'}});
  }
  expect(await h.call('write_on_canvas',patch)).toMatchObject({ok:false,error:{code:'canvas_selection_required'}});
  await h.call('resolve_canvas_by_title',{title:'Deck'});
  await h.call('read_canvas',{canvas_id:id,version:1});
  h.setHead(2);
  expect(await h.call('write_on_canvas',patch)).toMatchObject({ok:false,error:{code:'version_conflict',current_version:2}});
  expect(h.write).not.toHaveBeenCalled();
});
it('exposes usable object schemas, requires exact changed spans, and returns only a journal-verified canonical save',async()=>{
  const h=open(hint());const t=await h.get('write_on_canvas');expect(t.parameters).toMatchObject({type:'object',properties:{action:{enum:['replace','patch']},changes:{type:'array'}}});
  expect(await t.execute(patch)).toMatchObject({ok:false,error:{code:'stale_selection'}});
  expect(await h.call('read_canvas',{canvas_id:id,max_chars:12})).toMatchObject({output:{html:html.slice(0,12),next_offset:12}});
  expect(await t.execute(patch)).toMatchObject({ok:false,error:{code:'stale_selection'}});
  expect(await h.call('read_canvas',{canvas_id:id,version:1,offset:html.indexOf('Title'),max_chars:5})).toMatchObject({output:{html:'Title'}});
  expect(await t.execute({...patch,action:'replace',changes:undefined,html:'all'})).toMatchObject({ok:false});
  const updated=html.replace('Title','Updated');h.write.mockReturnValueOnce({binding_required:{html:updated,sha256:hash(updated),input_hash:hash('command')}});
  expect(await t.execute(patch)).toEqual({ok:true,output:saved});expect(h.attest).toHaveBeenCalledTimes(1);expect(h.write).toHaveBeenCalledTimes(2);
  const emitted=h.rpc.mock.calls.filter(([n])=>n==='write_native_canvas').map(([,a])=>a);
  expect(emitted[0]).toEqual(emitted[1]);expect(emitted[0]).toMatchObject({p_site_id:site,p_instance_id:instance,p_action_id:action,p_command:patch,p_exact_title:null});
  expect(await h.catalog.receipt()).toEqual(saved);expect(await h.names()).toContain('write_on_canvas');expect(await t.execute(patch)).toMatchObject({ok:false});
});
it('advances only the pinned revision, requires a fresh read and distinguishes corrections from replay',async()=>{
  const h=open(hint());
  const key=randomUUID();
  await h.call('read_canvas',{canvas_id:id});
  expect(await withToolInvocation(key,()=>h.call('write_on_canvas',patch))).toEqual({ok:true,output:saved});
  expect(await h.call('read_screen_context')).toMatchObject({output:{resource:{id,version:2}}});
  expect(await withToolInvocation(key,()=>h.call('write_on_canvas',patch))).toMatchObject({ok:false,error:{code:'tool_call_already_executed'}});
  const correction={...patch,expected_version:2,changes:[{old_text:'Updated',new_text:'Edited again'}]};
  expect(await withToolInvocation(randomUUID(),()=>h.call('write_on_canvas',correction))).toMatchObject({ok:false,error:{code:'stale_selection'}});
  expect(await h.call('read_canvas',{canvas_id:other})).toMatchObject({ok:false});
  expect(await h.call('read_canvas',{canvas_id:id})).toMatchObject({output:{version:2}});
  const latest={...saved,version:3,editor_path:`/canvas/${id}?version=3`};
  h.write.mockImplementationOnce(()=>{h.setHead(3);return latest;});h.journal.mockReturnValue(latest);
  expect(await withToolInvocation(randomUUID(),()=>h.call('write_on_canvas',correction))).toMatchObject({ok:true,output:latest});
  expect(await h.catalog.receipt()).toEqual(latest);
  expect(await h.call('read_screen_context')).toMatchObject({output:{resource:{id,version:3}}});
  const writes=h.rpc.mock.calls.filter(([name])=>name==='write_native_canvas');
  expect(writes).toHaveLength(2);
  expect(writes[0][1].p_call_key).not.toBe(writes[1][1].p_call_key);
});
it('can read and revise its own newly created item without guessing a title or selecting a different item',async()=>{
  const h=open();
  h.write.mockReturnValueOnce({...saved,version:1,editor_path:`/canvas/${id}?version=1`});
  h.journal.mockReturnValueOnce({...saved,version:1,editor_path:`/canvas/${id}?version=1`});
  const create={action:'create',title:'Deck',html};
  expect(await withToolInvocation(randomUUID(),()=>h.call('write_on_canvas',create))).toMatchObject({ok:true,output:{canvas_id:id,version:1}});
  expect(await h.call('read_canvas',{canvas_id:other})).toMatchObject({ok:false});
  expect(await h.call('read_canvas',{canvas_id:id,version:1})).toMatchObject({ok:true});
  expect(await withToolInvocation(randomUUID(),()=>h.call('write_on_canvas',patch))).toMatchObject({ok:true,output:saved});
  expect(h.write).toHaveBeenCalledTimes(2);
});
it('read-only editor/history links never write; contradictory links, stale pins and retarget requests cannot silently change target',async()=>{
  for(const h of [open(hint(true)),open(undefined,`read /canvas/${id}?version=1`),open(hint(),`edit /canvas/${id}?version=1`)]){
    expect(await h.names()).not.toContain('write_on_canvas');expect(await h.names()).not.toContain('list_canvases');
    expect(await h.call('read_canvas',{canvas_id:other})).toMatchObject({ok:false});
  }
  expect(()=>open(hint(),`edit /canvas/${other}`)).toThrow();expect(()=>open(undefined,`/canvas/${id} and /canvas/${other}`)).toThrow();
  const h=open(hint());await h.call('read_canvas',{canvas_id:id});const old=await h.get('write_on_canvas');h.setHead(2);
  expect(await old.execute(patch)).toMatchObject({ok:false});expect(h.write).not.toHaveBeenCalled();
});
it('rechecks media/actor before reused output, strips private metadata and never enqueues a job',async()=>{
  const h=open();await h.call('resolve_canvas_by_title',{title:'Deck'});await h.call('read_canvas',{canvas_id:id});
  h.state.media=false; // A worker opt-in is not a read permission.
  const media=await h.get('read_canvas_media_references'),a={canvas_id:id,version:1,layer_id:'clip'};
  expect(await media.execute({...a,version:2})).toMatchObject({ok:false});const got=await media.execute(a);
  expect(got).toMatchObject({output:{items:[{kind:'transcript',text:'Speech'}]}});expect(JSON.stringify(got)).not.toContain('do-not-forward');
  h.state.assets=false;await expect(h.catalog.inspect()).rejects.toMatchObject({code:'forbidden'});
  h.state.assets=true;h.state.actor_id=other;expect(await media.execute(a)).toMatchObject({ok:false,error:{code:'forbidden'}});
  expect(h.rpc.mock.calls.map(c=>c[0]).some(name=>/job|analy[sz]|claim/.test(name))).toBe(false);
});
it.each(['ambiguous transport','false receipt','revoked after prepare'] as const)('stops rather than retrying a possibly accepted write (%s)',async(mode)=>{
  const h=open(hint());await h.call('read_canvas',{canvas_id:id});const t=await h.get('write_on_canvas');
  if(mode==='ambiguous transport')h.write.mockImplementation(()=>{throw Error(html);});
  if(mode==='false receipt')h.journal.mockReturnValue({...saved,canvas_id:other});
  if(mode==='revoked after prepare')h.write.mockImplementation(()=>{h.caps.update=false;return {binding_required:{html,sha256:hash(html),input_hash:hash('p')}};});
  const result=await t.execute(patch);expect(result.ok).toBe(false);expect(JSON.stringify(result)).not.toContain(html);expect(result.error.code).toBe(mode==='revoked after prepare'?'forbidden':'unknown_outcome');
  expect(await t.execute(patch)).toMatchObject({ok:false});expect(h.write).toHaveBeenCalledTimes(1);expect(h.attest).not.toHaveBeenCalled();
});
