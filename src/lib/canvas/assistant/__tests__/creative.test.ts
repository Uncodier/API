import {randomUUID,randomBytes} from 'node:crypto';
import {CanvasBrandKit} from '../brand-kit';
import {compileComponent} from '../components';
import {inspectComposition} from '../composition';
import {previewSheet} from '../preview-stage';
import {storyboardInput} from '../preview';
import {parseCanvasDocument} from '../../source-index';
import {workspaceMediaReferences} from '../../workspace-media-references';
import {sampleCanvasLayer} from '../../runtime';
import {validateKeys} from '../../model-types';
import type {ScreenStore} from '../store';

const stage=(body:string)=>`<main class="cv-stage" data-cv-runtime="1" data-width="3840" data-height="2160" data-duration-ms="75000" data-fps="30">${body}</main>`;
const seconds=[2.5,7.5,14,23,33,43,53,63,72];
const example=stage('<div class="cv-layer cv-text" data-layer-id="a" data-in="5000" data-out="10000" style="--x:-100px;--w:200px;font-size:20px" data-keys=\'[{"t":1000,"x":100},{"t":3000,"x":100},{"t":4000,"x":300}]\'>A</div>');
it('retains shot semantics across edits and reports removed requirements and missing recordings',()=>{
  const brief=[{id:'search',from_ms:0,to_ms:18000,action:'Show search',technique:'recording'},
    {id:'end',from_ms:18000,to_ms:75000,action:'Show mark',technique:'brand'}];
  const withShots=(rows:unknown)=>example.replace('<main ',`<main data-cv-storyboard='${JSON.stringify(rows)}' `);
  const source=withShots(brief),report=inspectComposition(source);
  expect(report.storyboard?.[0]).toMatchObject({sample_second:9,missing_reference:true});
  expect(inspectComposition(example,[],source).warnings).toContain('STORYBOARD_REMOVED');
  expect(inspectComposition(withShots([brief[1]]),[],source).warnings).toContain('REVIEW_BRIEF_CHANGE');
  expect(inspectComposition(withShots([brief[0],brief[0]])).warnings).toContain('INVALID_STORYBOARD');
});
it('scopes nine samples, preserves order and rejects implicit or invalid moments',()=>{
  const s=previewSheet(example,seconds.map(t=>t*1000));
  expect(s).toMatchObject({rows:3,columns:3,width:1440,height:888});
  expect(s.document).not.toContain('#cv-stage-0 [data-cv-l="0"]');
  expect(s.document).toContain('#cv-stage-1 [data-cv-l="0"]{display:block!important');
  expect(s.document.indexOf('2.5 s')).toBeLessThan(s.document.indexOf('72 s'));
  expect(storyboardInput.safeParse({html:example,seconds}).success).toBe(true);
  for(const invalid of [[],[0],[0,0],[1,1.0001],[-1,1],[...seconds,74]])expect(storyboardInput.safeParse({html:example,seconds:invalid}).success).toBe(false);
  expect(()=>previewSheet(example,[0,75000])).toThrow();
});
it('projects only visible roots and reports missing media per sample even on dense timelines',()=>{
  const layers=Array.from({length:220},(_,i)=>`<div class="cv-layer cv-text" data-layer-id="a${i}" data-in="${i*300}" data-out="${i*300+300}" style="--w:300px;--h:200px;color:#171a17;font-size:36px;background:#ffffff;font-weight:500;line-height:1.3">${'word '.repeat(90)}</div>`);
  const html=stage(layers.join('')+'<div class="cv-layer cv-video" data-layer-id="clip" data-in="50000" data-out="58000"></div>');
  expect(html.length).toBeGreaterThan(130000);
  const result=previewSheet(html,seconds.map(t=>t*1000));
  expect(result.frames.filter(f=>f.missing_media)).toEqual([{second:53,missing_media:1}]);
  expect(result.document.length).toBeLessThan(30000);
});
it('does not confuse invisible or subpixel motion with perceptible movement',()=>{
  const fixture=(opacity:number,x:number)=>stage(`<div class="cv-layer cv-box" data-layer-id="b" style="--opacity:${opacity}" data-keys='[{"t":74999,"x":${x}}]'></div>`);
  const hidden=inspectComposition(fixture(0,900),[10]);
  expect(hidden.motion).toMatchObject({declared_motion_ms:74999,estimated_visible_motion_ms:0,estimated_perceptible_motion_ms:0});
  expect(hidden.warnings).toContain('REVIEW_INVISIBLE_MOTION');
  expect(inspectComposition(fixture(1,1)).motion).toMatchObject({estimated_visible_motion_ms:74999,estimated_perceptible_motion_ms:0});
});
it('holds each delayed isometric plane invisible until its own entrance',()=>{
  const result=compileComponent({recipe:'isometric_stack'});if(!result.html)throw Error('Missing layers');
  const {layers}=parseCanvasDocument(stage(result.html));
  expect(layers.map(l=>sampleCanvasLayer(l,0).opacity)).toEqual([0,0,0]);
  expect(layers.map(l=>sampleCanvasLayer(l,135).opacity)).toEqual([expect.any(Number),0,0]);
  expect(sampleCanvasLayer(layers[2],540).opacity).toBe(0);
  expect(layers.every(l=>sampleCanvasLayer(l,2500).opacity===1)).toBe(true);
});
it('unions concurrent key tracks, honors holds and ignores hidden motion',()=>{
  const html=example.replace('</main>',`<div class="cv-layer cv-text" data-layer-id="b" data-in="5500" data-enter="fade" data-enter-ms="1000">B</div><div class="cv-layer cv-box" data-layer-id="c" data-hidden="true" data-enter="zoom" data-enter-ms="75000"></div></main>`);
  const report=inspectComposition(html,[5,6.5]);
  expect(report.motion.without_interpolation_ms).toBe(72500);
  expect(report.samples[0]).toMatchObject({visible:1,edge_risk_indices:[0],small_inline_text_indices:[0]});
  expect(report.samples[1].edge_risk_indices).toEqual([]);
  expect(report.warnings).toEqual(expect.arrayContaining(['NO_BOUND_ASSETS','REVIEW_LONG_HOLDS']));
  expect(()=>inspectComposition(html,[75])).toThrow();
});
it('distinguishes unchanged middle scenes from new overlapping copy, not global CSS',()=>{
  const layer=(id:string)=>`<div class="cv-layer cv-text" data-layer-id="${id}" data-in="10000" data-out="58000">${id}</div>`;
  const before=stage(layer('first'));
  const after=stage(layer('first')+layer('second'));
  const report=inspectComposition(after,[4,23],before);
  expect(report.unchanged_layer_markup).toBe(1);
  expect(report.samples[0]).toMatchObject({unchanged_visible_markup:0,visible:0});
  expect(report.samples[1]).toMatchObject({unchanged_visible_markup:1,visible:2,text_box_overlap_risks:[[0,1]]});
});
it.each(['command','result_row','message','connection','reveal','isometric_stack'])('emits editable runtime layers for %s',recipe=>{
  const result=compileComponent({recipe,label:'<b>Safe & real</b>',detail:'Review',width:3840,height:2160,start_ms:23000,duration_ms:2400});
  if(!('html' in result) || !result.html)throw Error('Missing fragment');
  expect(result.html).not.toContain('<b>');
  const doc=parseCanvasDocument(stage(result.html));
  expect(doc.diagnostics).toEqual([]);
  expect(doc.layers.every(l=>l.editable && !sampleCanvasLayer(l,22999).visible && sampleCanvasLayer(l,24000).visible)).toBe(true);
  expect(doc.layers.length).toBeGreaterThan(0);
  if(recipe==='command')expect(inspectComposition(doc.source).layers.nested_html).toBe(1);
});
it.each(['parallax','converge'])('compiles 24 nonidentical tracks for %s',recipe=>{
  const result=compileComponent({recipe,count:24,width:3840,height:2160,duration_ms:200});
  if(!('tracks' in result) || !result.tracks)throw Error('Missing tracks');
  expect(result.tracks).toHaveLength(24);
  expect(new Set(result.tracks.map(t=>t.plane)).size).toBe(3);
  expect(result.tracks.every(t=>validateKeys(t.keys,200))).toBe(true);
  for(const {keys} of result.tracks)for(const pose of keys){
    if(pose.x===undefined)continue;
    expect(pose.x).toBeGreaterThanOrEqual(87);expect(pose.y).toBeGreaterThanOrEqual(87);
    expect(pose.x+pose.w!).toBeLessThanOrEqual(3840-87);expect(pose.y!+pose.h!).toBeLessThanOrEqual(2160-87);
  }
  expect(new Set(result.tracks.map(t=>JSON.stringify(t.keys))).size).toBe(24);
});
it('accepts only eligible private sources, never returns storage locators and fences revoked generations',async()=>{
  const site=randomUUID(),id=randomUUID(),unavailable=randomUUID(),mime='image/png';
  const source={id,digest:randomBytes(32).toString('hex'),mime,bytes:1000,object_id:randomUUID(),object_version:'private-generation'};
  const row={id,name:'Official logo',file_type:mime,file_size:1000,public_media:false,insertable:false};
  const store={designTokens:async()=>({primary_color:'#171a17',primary_font:'Inter',accent_color:'url(bad)',internal:'hidden'}),
    rpc:jest.fn(async(name:string,args:any)=>{
      expect(args.p_site_id).toBe(site);
      if(name==='canvas_asset_catalog')return {items:[row,{...row,id:unavailable,name:'https://example.invalid/private'}],next:null};
      if(name==='canvas_workspace_images')return [source];throw Error('unexpected');
    })} as unknown as ScreenStore;
  const kit=new CanvasBrandKit(store,site),result=await kit.read({});
  expect(result.tokens).toEqual({primary_color:'#171a17',primary_font:'Inter'});
  expect(JSON.stringify(result)).not.toMatch(/example.invalid|hidden|private-generation|object_id|url\(bad\)/);
  expect(result.resources[1]).toMatchObject({status:'needs_canvas_upload'});
  expect(result.resources[1]).not.toHaveProperty('marker');
  const logo=result.resources[0];
  if(!('layer' in logo))throw Error('Missing playback layer');
  const doc=parseCanvasDocument(stage(logo.layer));
  expect(workspaceMediaReferences(doc)).toEqual([expect.objectContaining({kind:'image',id,digest:source.digest})]);
  await kit.recheck(true);await expect(kit.recheck(false)).rejects.toMatchObject({code:'forbidden'});
  source.object_version='changed';await expect(kit.recheck(true)).rejects.toMatchObject({code:'stale_selection'});
  await expect(kit.read({site_id:randomUUID()})).rejects.toMatchObject({code:'invalid_input'});
});