import {randomUUID,createHash} from 'node:crypto';
import {privateVisualMessages} from '../media-vision';
import {filterImages,MAX_SCREENSHOT_HISTORY} from '../../../custom-automation/executor/vision';
import {MediaEvidence} from '../media-reader';
import {hasCanvasInput} from '../../../services/robot-instance/preview-evidence';
import {resolveCustomerDispatch,currentAssistantRouting} from '../../../services/ai/customer-routing';
import type {ScreenStore} from '../store';
jest.mock('../../../services/ai/customer-routing',()=>({resolveCustomerDispatch:jest.fn(),currentAssistantRouting:jest.fn()}));
const site=randomUUID(),canvas=randomUUID(),asset=randomUUID(),frame=randomUUID();
const bytes=Buffer.from([255,216,255,217]),digest=createHash('sha256').update(bytes).digest('hex'),routing={siteId:site,payer:'platform' as const};
beforeEach(()=>{jest.mocked(currentAssistantRouting).mockResolvedValue(routing);});
afterEach(()=>{jest.resetAllMocks();jest.restoreAllMocks();});
it('fetches private JPEGs only by authorized revision/layer/ref and never returns pixel payload in reference results',async()=>{
  const row={canvas_id:canvas,version:1,html:`<main class="cv-stage" data-cv-runtime="1" data-width="640" data-height="480" data-duration-ms="5000"><div class="cv-layer cv-video" data-layer-id="clip" data-asset-id="${asset}"></div></main>`,sha256:'f'.repeat(64)};
  const item={id:frame,kind:'frame',width:48,height:24,source_from_ms:500,source_to_ms:500,timeline_from_ms:1200,timeline_to_ms:1200};
  const page={status:'ready',coverage:[],items:[item],next_cursor:null};const rpc=jest.fn(async(name:string)=>name==='canvas_media_frame'?{jpeg:bytes.toString('base64'),sha256:digest,width:48,height:24}:page);
  const media=new MediaEvidence({rpc} as unknown as ScreenStore,site);expect(await media.available(row,['clip'])).toBe(true);
  expect(await media.read({canvas_id:canvas,version:1,layer_id:'clip'})).toEqual(page);expect(await media.frame({...row,version:2})).toBeUndefined();
  expect(await media.frame(row)).toEqual({id:frame,timeline_ms:1200,jpeg:bytes.toString('base64')});
  expect(rpc).toHaveBeenLastCalledWith('canvas_media_frame',{p_site_id:site,p_canvas_id:canvas,p_version:1,p_layer_id:'clip',p_reference_id:frame});
  rpc.mockRejectedValue(new Error('Revoked'));await expect(media.frame(row)).rejects.toThrow();
});
it('checks the admitted Brain level before and after rendering a customer preview',async()=>{
  const customer={payer:'customer' as const,siteId:site,policyVersion:1,credentialVersion:1,connectionId:randomUUID()};
  const modelId='openai/gpt-6.3-astra';
  jest.mocked(currentAssistantRouting).mockResolvedValue(customer);
  jest.mocked(resolveCustomerDispatch).mockResolvedValue({apiKey:randomUUID(),modelId,contextLength:128000});
  const session={hasMediaSample:()=>true,discardPreview:jest.fn(),mediaSample:jest.fn().mockResolvedValue({
    id:'canvas-preview',jpeg:bytes.toString('base64'),timeline_ms:0,preview:{draft:false,version:1,placeholders:false},
  })};
  const visual=await privateVisualMessages(session,customer,modelId,[],'astra-max');
  expect(visual?.[0].content).toContainEqual(expect.objectContaining({type:'image_url'}));
  expect(resolveCustomerDispatch).toHaveBeenCalledTimes(2);
  for(const call of jest.mocked(resolveCustomerDispatch).mock.calls) {
    expect(call).toEqual([customer,'tools',['text','vision','tools'],'astra-max']);
  }
  expect(await privateVisualMessages(session,customer,'other/model',[],'astra-max')).toBeUndefined();
  expect(session.mediaSample).toHaveBeenCalledTimes(1);
});
it('delivers a platform preview on the current Assistant model without a separate model or flag',async()=>{
  const session={hasMediaSample:()=>true,discardPreview:jest.fn(),mediaSample:jest.fn().mockResolvedValue({
    id:'canvas-preview',jpeg:bytes.toString('base64'),timeline_ms:0,preview:{draft:false,version:1,placeholders:false},
  })};
  expect(await privateVisualMessages(session,routing,'',[])).toBeUndefined();
  expect(session.mediaSample).not.toHaveBeenCalled();
  const visual=await privateVisualMessages(session,routing,'selected',[]);
  expect(visual?.[0].content).toContainEqual(expect.objectContaining({type:'image_url'}));
  expect(resolveCustomerDispatch).not.toHaveBeenCalled();
});
it('distinguishes a single draft instant from sampled footage and rechecks routing after rendering',async()=>{
  const sample=jest.fn().mockResolvedValue({id:'canvas-preview',jpeg:bytes.toString('base64'),timeline_ms:1250,preview:{draft:true,version:3,placeholders:true}});
  const session={hasMediaSample:()=>true,mediaSample:sample,discardPreview:jest.fn()};
  const visual=await privateVisualMessages(session,routing,'selected',[]);
  expect(JSON.parse(JSON.stringify(visual?.[0].content))).toEqual([expect.objectContaining({text:expect.stringMatching(/unsaved draft.*1.25 s.*placeholders/)}),
    {type:'image_url',image_url:{detail:'high',url:'data:image/jpeg;base64,'+bytes.toString('base64')}}]);
  expect(session.discardPreview).toHaveBeenCalledTimes(1);
  jest.mocked(currentAssistantRouting).mockResolvedValueOnce(routing).mockResolvedValueOnce({...routing,siteId:randomUUID()});
  await expect(privateVisualMessages(session,routing,'selected',[])).rejects.toThrow('route changed');
});
it('retains explicit references and removes the attached claim when five images win selection',async()=>{
  const info=jest.spyOn(console,'info').mockImplementation(()=>{});
  const session={hasMediaSample:()=>true,hasPreview:()=>true,discardPreview:jest.fn(),mediaSample:jest.fn().mockResolvedValue({
    id:'canvas-preview',jpeg:bytes.toString('base64'),timeline_ms:0,preview:{draft:true,version:1,placeholders:false},
  })};
  const refs=Array.from({length:5},(_,i)=>{
    const url=`https://example.invalid/${i}.png`;
    return {role:'user' as const,content:[{type:'text' as const,text:`Image reference: {"current_attachment":true}\nSource URL: ${url}`},
      {type:'image_url' as const,image_url:{url}}]};
  });
  const view=await privateVisualMessages(session,routing,'selected',refs);
  filterImages(view!,MAX_SCREENSHOT_HISTORY);
  const result=JSON.stringify(view!.at(-1));
  expect(result).toContain('omitted_image_limit');expect(result).not.toContain('layout attached');
  expect(JSON.stringify(info.mock.calls)).toContain('omitted_image_limit');
  expect(result).not.toContain('image_url');expect(refs.every(m=>m.content[1].type==='image_url')).toBe(true);
});
it('returns private failure reasons, never a false image or a renderer exception',async()=>{
  const session={hasMediaSample:()=>true,hasPreview:()=>true,discardPreview:jest.fn(),mediaSample:jest.fn().mockResolvedValue(undefined)};
  expect((await privateVisualMessages(session,routing,'',[]))?.[0].content).toContain('vision_unavailable');
  expect(session.mediaSample).not.toHaveBeenCalled();
  expect((await privateVisualMessages(session,routing,'selected',[]))?.[0].content).toContain('render_failed');
  session.mediaSample.mockResolvedValue({jpeg:'a'.repeat(1400001)});
  expect((await privateVisualMessages(session,routing,'selected',[]))?.[0].content).toContain('context_exceeded');
  expect(session.discardPreview).toHaveBeenCalledTimes(3);
});
it('requires an approved route and fetches fresh bytes for that model only; does not mutate text history',async()=>{
  const sample=jest.fn().mockResolvedValue({id:frame,jpeg:bytes.toString('base64'),timeline_ms:1200});const session={hasMediaSample:()=>true,mediaSample:sample,discardPreview:jest.fn()};
  const text=[{role:'user' as const,content:'Identify the sample'}];
  expect(await privateVisualMessages(session,routing,'',text)).toBeUndefined();expect(sample).not.toHaveBeenCalled();
  const visual=await privateVisualMessages(session,routing,'selected',text);
  expect(hasCanvasInput(visual)).toBe(true);
  expect(JSON.parse(JSON.stringify(visual?.[1].content))).toEqual([expect.objectContaining({type:'text'}),{type:'image_url',image_url:{detail:'low',url:'data:image/jpeg;base64,'+bytes.toString('base64')}}]);expect(text).toHaveLength(1);
  const customer={payer:'customer' as const,siteId:site,policyVersion:1,credentialVersion:1,connectionId:randomUUID()};jest.mocked(currentAssistantRouting).mockResolvedValue(customer);
  await expect(privateVisualMessages(session,routing,'selected',text)).rejects.toThrow('route changed');
  jest.mocked(resolveCustomerDispatch).mockRejectedValue(new Error('No combined image/tools policy'));expect(await privateVisualMessages(session,customer,'selected',text)).toBeUndefined();expect(sample).toHaveBeenCalledTimes(1);
});
