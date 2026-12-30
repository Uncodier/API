import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {previewStage} from '../preview-stage';
import {previewInput} from '../preview';
import {parseCanvasDocument} from '../../source-index';
import {toolParameters} from '../caption-edit';

const html=`<main class="cv-stage" data-cv-runtime="1" data-width="600" data-height="900" data-duration-ms="4000">
<div class="cv-layer cv-html" data-layer-id="title" data-in="1000" data-out="3000" data-keys='[{"t":1000,"x":200}]' style="--x:0px;--y:40px;--w:300px;--h:150px">
<div style="display:flex;gap:12px;background:url(https://example.invalid)"><strong>One</strong><span>Two</span></div>
<script>throw Error('never')</script><img src="https://example.invalid/a"/></div></main>`;
const saved={canvas_id:randomUUID(),version:1};
it('requires a specific second in the public schema and validates precision and draft identity',()=>{
  expect(toolParameters(previewInput).required).toContain('second');
  for(const second of [undefined,null,'1',-1,Infinity,0.0001,7200])expect(previewInput.safeParse({...saved,second}).success).toBe(false);
  for(const second of [0,1.001,3.999])expect(previewInput.safeParse({...saved,second}).success).toBe(true);
  for(const bad of [{},{version:1},{canvas_id:saved.canvas_id},{html,changes:[{old_text:'a',new_text:'b'}]},{...saved,url:'https://example.invalid'}]){
    expect(previewInput.safeParse({...bad,second:0}).success).toBe(false);
  }
  expect(()=>previewStage(html,4000)).toThrow();expect(()=>previewStage('<div>not a stage</div>',0)).toThrow();
});
it('samples clip-local poses at exact composition ms and projects inert HTML without source locators',()=>{
  const stage=previewStage(html,1500);
  expect(stage).toMatchObject({width:960,height:1440,media_placeholders:true});
  expect(stage.document).toContain('translate(100px,40px)');
  expect(stage.document).toContain('display:flex;gap:12px');
  expect(stage.document).not.toMatch(/<script|never|example.invalid|data-keys/);
  for(const t of [999,3000]){
    const hidden=previewStage(html,t);
    expect(hidden.document).not.toContain('data-cv-l="0"');expect(hidden.media_placeholders).toBe(false);
  }
  expect(previewStage(html,1000).document).toContain('translate(0px,40px)');
});
it('ships a renderable, editable hybrid example in the design skill',()=>{
  const skill=readFileSync('src/skills/canvas-design/SKILL.md','utf8');
  const example=skill.split('```html')[1].split('```')[0];
  const doc=parseCanvasDocument(example);
  expect(doc.diagnostics).toEqual([]);
  expect(doc.layers.map(l=>l.kind)).toEqual(['box','svg','html','text']);
  expect(doc.layers.every(l=>l.editable)).toBe(true);
  expect(previewStage(example,2500).document).toContain('ASTRONOMÍA');
});
it('keeps the launch skill handoff continuous at the cut and its storyboard in source only',()=>{
  const source=readFileSync('src/skills/product-launch-film/SKILL.md','utf8').split('```html')[1].split('```')[0];
  expect(parseCanvasDocument(source).diagnostics).toEqual([]);
  const shot=previewStage(source,3000);
  expect(shot.document).toContain('translate(697px,476px)');
  expect(shot.document).not.toContain('data-cv-storyboard');
  expect(shot.document).not.toContain('Selection applied');
  expect(previewStage(source,4500).document).toContain('Selection applied');
});