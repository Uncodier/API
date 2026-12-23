import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parseScreenContextHint, type ScreenContextHint } from '../screen-context';

export const uuid = z.string().uuid().transform(id=>id.toLowerCase());
export const nodeClock = z.string().max(40).datetime({offset:true});
export const version = z.number().int().positive().max(2147483647);
export const errorCodes = {
  speech_retry_unverified:[409,'No new audio was sent. The previous attempt could not be verified as safe to repeat for this clip. Check revision history and transcription usage.'],
  captions_not_saved:[422,'Captions were prepared but not saved. Check transcription usage before making another request.'],
  transcription_disabled:[403,'Timed transcription is unavailable for this request. You can supply timed captions instead.'],
  transcription_unavailable:[503,'The transcription service is unavailable. Check usage before making another request.'],
  clip_unavailable:[422,'This layer has no verified, visible workspace video in the current revision. Inspect the Canvas and its media references.'],
  clip_ambiguous:[422,'More than one visible video matches. Inspect the layers and specify the intended layer_id.'],
  clip_too_long:[422,'The video layer exceeds the two-minute transcription limit.'],
  clip_out_of_range:[422,'The layer starts beyond the available source audio. Check its trim and media offset.'],
  decoder_unavailable:[503,'The server audio decoder is unavailable. No audio was sent for transcription.'],
  audio_decode_failed:[422,'The video was found but its audio could not be decoded reliably. No audio was sent for transcription.'],
  no_audio:[422,'The clip has no usable audio in this interval.'],
  timing_unavailable:[422,'Speech timing could not be verified. Check usage before trying again or supply timed captions.'],
  transcription_unconfirmed:[503,'Transcription or its charge is unconfirmed. Check usage before making another request.'],
  invalid_input: [400,'Invalid screen request.'], unauthorized:[401,'A verified user session is required.'],
  forbidden:[403,'Screen access is unavailable.'], not_found:[404,'The bound resource is unavailable.'],
  stale_selection:[409,'The selected object or revision has changed. Select it again.'],
  operation_mismatch:[409,'The request or operation ID was already used for different input.'],
  version_conflict:[409,'The head changed. Compare revisions before making a new edit.'], patch_conflict:[409,'The requested text did not match exactly once.'],
  quota_exceeded:[422,'The request exceeds its quota.'], archived:[409,'The target is archived.'],
  asset_unavailable:[422,'A referenced asset is unavailable.'], invalid_binding:[422,'Cannot bind this source. Check marked layers for ambiguous HTML, unsupported markers, duplicate IDs or invalid clip timing.'],
  payload_too_large:[413,'The input is too large.'],
  insufficient_credits:[402,'Insufficient credits for this request.'], unavailable:[503,'Screen assistant is unavailable.'],
  unknown_outcome:[503,'The outcome is unconfirmed. Reconcile this request; do not start it again.'],
} as const;
export type Code = keyof typeof errorCodes;
export class ScreenError extends Error {
  constructor(readonly code: Code, readonly currentVersion?: number) { super(errorCodes[code][1]); }
  publicError() {return {code:this.code,message:this.message,...(this.currentVersion ? {current_version:this.currentVersion}:{})};}
}
export function fail(code: Code): never { throw new ScreenError(code); }
export function dbResult(raw:any): any {
  if (!raw?.error) return raw;
  const code = raw.error.code;
  if (typeof code !== 'string' || !Object.hasOwn(errorCodes,code)) fail('unavailable');
  throw new ScreenError(code as Code,code==='version_conflict' && version.safeParse(raw.error.current_version).success ? raw.error.current_version:undefined);
}
const input = z.object({site_id:uuid,instance_id:uuid.optional(),instance_node_id:uuid.optional(),request_id:uuid,
  message:z.string().min(1).max(16000).refine(s=>!!s.trim()),node_run_updated_at:nodeClock.optional(),screen_read_only:z.boolean().default(false),screen_context:z.unknown().optional(),
  collection_context:z.object({schema_version:z.literal(1),screen_key:z.literal('canvases')}).strict().optional()}).strict();
export function parseSubmission(raw:unknown) {
  const res=input.safeParse(raw); if(!res.success) fail('invalid_input');
  const {screen_context,collection_context,...fields}=res.data;
  if ((screen_context!==undefined)===Boolean(collection_context)) fail('invalid_input');
  let hint:ScreenContextHint | undefined;
  if(screen_context!==undefined) {try {hint=parseScreenContextHint(screen_context);} catch {fail('invalid_input');}}
  if ((hint?.screen_key==='contentCreator')!==Boolean(fields.instance_node_id) || (fields.instance_node_id && !fields.instance_id)) fail('invalid_input');
  if(fields.node_run_updated_at && (!fields.instance_node_id || fields.screen_read_only)) fail('invalid_input');
  // Every field (including nested refs) comes from a canonical parser. Never hash
  // or persist the authorization header. The original prompt stays request-local.
  const value={...fields,hint};
  return {...value,fingerprint:createHash('sha256').update(JSON.stringify(value)).digest('hex')};
}
export type Submission = ReturnType<typeof parseSubmission>;
const source=z.string().max(262144).refine(s=>Buffer.byteLength(s)<=262144 && !s.includes('\0') && Buffer.from(s,'utf8').toString('utf8')===s);
const base={canvas_id:uuid,expected_version:version,summary:z.string().max(500).optional()};
export const writeInput=z.discriminatedUnion('action',[
  z.object({...base,action:z.literal('replace'),html:source}).strict(),
  z.object({...base,action:z.literal('patch'),changes:z.array(z.object({old_text:source.refine(s=>s.length>0),new_text:source}).strict()).min(1).max(100)}).strict(),
]);
export const readInput=z.object({canvas_id:uuid,version:version.optional(),offset:z.number().int().nonnegative().optional(),max_chars:z.number().int().min(1).max(8000).optional()}).strict();
export const cursor=z.object({updated_at:z.string().datetime({offset:true}),id:uuid}).strict();
export const listInput=z.object({query:z.string().max(200).optional(),limit:z.number().int().min(1).max(100).optional(),cursor:cursor.optional()}).strict();
export const snapshot=z.object({canvas_id:uuid,version,head_version:version,html:source,sha256:z.string().regex(/^[a-f0-9]{64}$/),bytes:z.number().int().min(0).max(262144),runtime_version:z.string().max(64).nullable(),duration_ms:version.nullable(),archived_at:z.string().nullable(),permissions:z.object({update:z.boolean()})});
const receipt=z.object({saved:z.literal(true),changed:z.boolean(),canvas_id:uuid,version,editor_path:z.string()});
export type Receipt=z.infer<typeof receipt>;
export function savedReceipt(raw:unknown,canvasId:string,expected?:number):Receipt {
  const r=receipt.safeParse(raw);
  if(!r.success || r.data.canvas_id!==canvasId || (expected!==undefined && r.data.version!==expected+Number(r.data.changed)) ||
      r.data.editor_path!==`/canvas/${canvasId}?version=${r.data.version}`) fail('unknown_outcome');
  return r.data;
}
export function sourcePage(row:z.infer<typeof snapshot>,offset:number,max:number) {
  const splits=(i:number)=>i>0 && i<row.html.length && /[\uDC00-\uDFFF]/.test(row.html[i]);
  if(offset>row.html.length || splits(offset)) fail('invalid_input');
  let end=Math.min(offset+max,row.html.length); if(splits(end)) end--;
  if(end===offset && offset<row.html.length) fail('invalid_input');
  const {canvas_id,version,sha256,bytes,runtime_version}=row;
  return {canvas_id,version,sha256,bytes,runtime_version,html:row.html.slice(offset,end),offset,next_offset:end<row.html.length?end:null};
}
