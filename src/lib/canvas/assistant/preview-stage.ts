import { projectionParts } from '../projection';
import { sampleCanvasLayer } from '../runtime';
import { parseCanvasDocument } from '../source-index';
import { fail } from './contract';
import type { CanvasDocument } from '../model-types';

/** A still of the editor's positive HTML/SVG projection, not a page load of the
 * source. The renderer receives no bindings, URLs, scripts or media bytes. */
export function previewStage(source:string, timelineMs:number) {
  return previewSheet(source,[timelineMs]);
}

function cell(doc:CanvasDocument,parts:NonNullable<ReturnType<typeof projectionParts>>['parts'],time:number,root:string) {
  const styles:string[]=[],content:string[]=[];
  let missing_media=0;
  for(const {index,html} of parts){
    if(index!==undefined){
      const layer=doc.layers[index],p=sampleCanvasLayer(layer,time);
      if(!p.visible || p.opacity<=0 || layer.kind==='audio')continue;
      const selector=`#${root} [data-cv-l="${index}"]`;
      const filter=html.match(/^[^>]* data-cv-filter="([a-zA-Z0-9#(),. %/-]+)"/)?.[1];
      styles.push(`${selector}{display:block!important;width:${p.w}px!important;height:${p.h}px!important;opacity:${p.opacity}!important;transform:translate(${p.x}px,${p.y}px) rotate(${p.rotate}deg) scale(${p.scale});${filter?`filter:${filter}`:''}}`);
    }
    missing_media+=html.match(/<span data-cv-fallback=/g)?.length??0;
    content.push(html);
  }
  return {styles:styles.join('\n'),content:content.join(''),frame:{second:time/1000,missing_media}};
}

/** One opaque document and screenshot for all samples. Each cell uses the
 * same inert projection with its own scoped CSS, poses and clipping region. */
export function previewSheet(source:string, times:number[]) {
  const doc=parseCanvasDocument(source);
  if(!doc.managed || !times.length || times.length>9 || new Set(times).size!==times.length ||
    times.some(t=>!Number.isInteger(t) || t<0 || t>=doc.durationMs))fail('invalid_input');
  const projected=projectionParts(doc);if(!projected)fail('invalid_input');
  const {parts,css}=projected;
  const columns=times.length<=4?Math.min(2,times.length):3, rows=Math.ceil(times.length/columns);
  const caption=times.length===1?0:26;
  const scale=Math.min(1440/(columns*doc.width),(1440/rows-caption)/doc.height);
  const w=Math.max(1,Math.round(doc.width*scale)),h=Math.max(1,Math.min(Math.floor(1440/rows)-caption,Math.round(doc.height*scale)));
  const width=w*columns,height=(h+caption)*rows;
  const styles:string[]=[css.replaceAll('#cv-stage ','.stage ')],cells:string[]=[],frames=[];
  let bytes=Buffer.byteLength(css);
  for(const [index,t] of times.entries()){
    const root=`cv-stage-${index}`;
    const {content,styles:pose,frame}=cell(doc,parts,t,root);
    bytes+=Buffer.byteLength(content)+Buffer.byteLength(pose);
    if(bytes>1024*1024)fail('payload_too_large');
    styles.push(pose);frames.push(frame);
    const label=caption?`<header>${t/1000} s</header>`:'';
    cells.push(`<section style="left:${index%columns*w}px;top:${Math.floor(index/columns)*(h+caption)}px">${label}<div class="stage" id="${root}">${content}</div></section>`);
  }
  const document=`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';base-uri 'none'"><style>
html,body{margin:0;overflow:hidden}*{box-sizing:border-box}
body{background:#121212}body>section{position:absolute;width:${w}px;height:${h+caption}px;overflow:hidden}body>section>header{height:${caption}px;background:#171717;color:white;font:16px/26px monospace;padding-left:8px}
.stage{position:absolute;left:0;top:${caption}px;overflow:hidden;isolation:isolate;width:${doc.width}px;height:${doc.height}px;background:white;transform-origin:0 0;transform:scale(${scale});color:#181818;font:16px system-ui,sans-serif}
[data-cv-l]{position:absolute;top:0;left:0;margin:0;display:none;transform-origin:center}
[data-cv-media]{display:block}.stage [data-cv-fallback]{display:flex;align-items:center;justify-content:center;padding:4px;overflow:hidden;background:#e7e7ea;color:#41414c}
.stage [data-cv-l]>[data-cv-fallback]{position:absolute;inset:0;z-index:1;container-type:size}
.stage [data-cv-l]>[data-cv-fallback]>svg{width:clamp(24px,24cqmin,144px);height:auto;max-height:58%;flex:none}
${styles.join('\n')}</style>${cells.join('')}`;
  if(Buffer.byteLength(document)>1024*1024)fail('payload_too_large');
  return {document,width,height,columns,rows,frames,duration_ms:doc.durationMs,media_placeholders:frames.some(f=>f.missing_media>0),diagnostics:doc.diagnostics.length};
}