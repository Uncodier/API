import { z } from 'zod';
import { fail, uuid, version, writeInput, type snapshot } from './contract';
import { applyChanges, checkCanvasEdit } from './render-check';
import { previewStage } from './preview-stage';

export const previewInput=z.object({
  second:z.number().finite().min(0).lt(7200).describe('Required composition second, e.g. 2.5. Millisecond precision, strictly before the end.'),
  canvas_id:uuid.optional(), version:version.optional(),
  html:writeInput.options[0].shape.html.optional(), changes:writeInput.options[1].shape.changes.optional(),
}).strict().refine(a=>{
  const ms=Math.round(a.second*1000);
  return ms/1000===a.second && !(a.html!==undefined && a.changes) &&
    (a.canvas_id ? !!a.version : a.version===undefined && a.html!==undefined);
});
export const previewDescription='Request ONE private Canvas layout still at an explicit composition second. Use canvas_id + version for a saved frame; optionally add changes or html to preview an authorized draft before saving. Only new drafts omit both IDs and supply html. Call alone, then inspect the attached image; JSON is not visual evidence. No save. Media placeholders and fallback fonts, not video pixels.';
export type PreviewInput=z.infer<typeof previewInput>;
type Row=z.infer<typeof snapshot>;
type Stage=ReturnType<typeof previewStage>;
type Target={row?:Row;create:boolean;edit:boolean};

/** Single-use request-local projection. Do not spend sandbox time until the
 * inference adapter has checked the private vision route. No JPEG cache. */
export class CanvasPreview {
  private attempts=0;
  private pending?:{stage:Stage;timeline_ms:number;draft:boolean;digest?:string;input:PreviewInput};
  hasFrame(){return !!this.pending;}
  clear(){this.pending=undefined;}
  request(input:PreviewInput,target:Target,requireRead:(row:Row,changes?:PreviewInput['changes'])=>void){
    if(this.pending || this.attempts>=3)fail('quota_exceeded');
    const {canvas_id,version,html,changes,second}=input;
    const draft=html!==undefined || !!changes;
    const row=canvas_id?target.row:undefined;
    if(canvas_id){
      if(!row || row.canvas_id!==canvas_id || row.version!==version)fail('stale_selection');
      if(draft){
        if(!target.edit || !row.permissions.update || row.head_version!==version)fail('forbidden');
        requireRead(row,changes);
      }
    }else if(!target.create || html===undefined)fail('forbidden');
    const original=row?.html??'';
    const source=changes?applyChanges(original,changes):html??original;
    if(draft)checkCanvasEdit({action:'replace',html:source},original);
    const timeline_ms=Math.round(second*1000);
    const stage=previewStage(source,timeline_ms);
    this.pending={stage,timeline_ms,draft,digest:row?.sha256,input:{canvas_id,version,second}};
    this.attempts++;
    return {status:'requested',draft,second,timeline_ms,duration_ms:stage.duration_ms,media_placeholders:stage.media_placeholders,
      diagnostics:stage.diagnostics,visual_check:'Only if an image arrives. Do not infer motion or missing media.'};
  }
  async frame(current:(input:PreviewInput,draft:boolean)=>Promise<Target>,signal?:AbortSignal){
    const pending=this.pending;this.clear();if(!pending)return;
    const {stage,timeline_ms,draft,digest,input}=pending;
    const check=async()=>{
      signal?.throwIfAborted();
      const {row,edit,create}=await current(input,draft);
      if(input.canvas_id){
        if(!row || row.canvas_id!==input.canvas_id || row.version!==input.version || row.sha256!==digest)fail('stale_selection');
        if(draft && (!edit || !row.permissions.update || row.head_version!==row.version))fail('forbidden');
      }else if(!create)fail('forbidden');
    };
    await check();
    let bytes:Buffer;
    try {
      const {renderCanvasStage}=await import('../../cloud-files/inspect-renderer');
      bytes=await renderCanvasStage(stage.document,stage.width,stage.height,signal);
    }catch{signal?.throwIfAborted();return;}
    await check();
    return {id:'canvas-preview',timeline_ms,jpeg:bytes.toString('base64'),
      preview:{draft,version:input.version,placeholders:stage.media_placeholders}};
  }
}