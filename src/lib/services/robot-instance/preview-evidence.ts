// Only live host code can mark evidence. Enumerable symbol survives the
// request builder's shallow copies, never JSON, checkpoints or provider fields.
const preview=Symbol('private-preview');
const sample=Symbol('private-sample');
export type PreviewTrace={id:string;frames:number};
type PreviewStatus='requested'|'authorized'|'render_started'|'rendered'|'partial_render'|'render_failed'|'context_exceeded'|
  'vision_unavailable'|'route_changed'|'access_failed'|'cancelled'|'attached'|'duplicate_preview'|'omitted_image_limit'|
  'invalid_image'|'selected'|'omitted_after_selection'|'included_in_provider_request'|'provider_response'|'provider_error'|'request_build_failed';

// Whitelist the whole record. No content, raw exceptions, user/site IDs, URLs,
// provider credentials, or tool input. The opaque ID is new for every preview.
export function previewEvent(trace:PreviewTrace|undefined,status:PreviewStatus,
  phase?:'provision'|'isolate'|'render'|'read output'|'load'|'preflight'|'recheck'|'budget'|'dispatch'){
  if(!trace)return;
  console.info(JSON.stringify({event:'canvas_preview',preview_id:trace.id,frames:trace.frames,status,phase}));
}
export function markPreview<T extends object>(part:T,trace:PreviewTrace):T {
  return Object.assign(part,{[preview]:trace});
}
// Samples retain normal history priority but share the same model pin.
export function markSample<T extends object>(part:T):T {
  return Object.assign(part,{[sample]:true});
}
export function hasCanvasInput(messages:unknown){
  return Array.isArray(messages) && messages.some(row=>row?.role==='user' && Array.isArray(row.content) &&
    row.content.some((part:any)=>part?.type==='image_url' && (isPreview(part) || sample in part)));
}
export function previewTrace(part:unknown):PreviewTrace|undefined{
  if(part && typeof part==='object' && preview in part)return (part as {[preview]:PreviewTrace})[preview];
}
export function isPreview(part:unknown){
  return !!previewTrace(part);
}
export function requestPreview(messages:unknown):PreviewTrace|undefined{
  if(!Array.isArray(messages))return;
  for(const row of messages){
    if(row?.role!=='user'||!Array.isArray(row.content))continue;
    for(const part of row.content){
      if(part?.type==='image_url' && isPreview(part))return previewTrace(part);
    }
  }
}