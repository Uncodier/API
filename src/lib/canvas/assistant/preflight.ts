import { fail,snapshot,type Submission } from './contract';
import type { ScreenStore } from './store';
import { resolveCanvasSelection } from '../resolve-selection';

/** No admission row, conversation, provider call, or mutation on a stale hint.
 * Check against the identical immutable revision again inside the turn. */
export async function validateSelection(store:ScreenStore,s:Submission) {
  const hint=s.hint;
  const scope=await store.rpc('read_workspace_screen_scope',{p_site_id:s.site_id});
  if(scope?.actor_id!==store.actor || scope.site_id!==s.site_id || scope.location_restricted!==false ||
    !Array.isArray(scope.blocked_screens)) fail('forbidden');
  if(hint?.screen_key==='assets') {
    if((await store.rpc('read_screen_assistant_features',{p_site_id:s.site_id}))?.assistant!==true) fail('forbidden');
  } else if(scope.canvas_features?.editor!==true || scope.canvas_features.assistant!==true) fail('forbidden');
  const denied=new Set(['owner','admin'].includes(scope.role)?[]:scope.blocked_screens);
  if(['aiWorkspace','robots',hint?.screen_key??'canvases'].some(k=>denied.has(k))) fail('forbidden');
  if(!hint)return;
  const ids=hint.selection.flatMap(r=>r.kind==='asset'?[r.id]:[]);
  if(hint.resource.kind==='asset') ids.push(hint.resource.id);
  if(ids.length) {if(denied.has('assets')) fail('forbidden');await store.assets(s.site_id,[...new Set(ids)]);}
  if(hint.resource.kind==='canvas') {
    if(denied.has('canvases')) fail('forbidden');
    const r=snapshot.safeParse(await store.rpc('canvas_snapshot',{p_site_id:s.site_id,p_canvas_id:hint.resource.id,p_version:hint.resource.version}));
    if(!r.success || r.data.canvas_id!==hint.resource.id || r.data.version!==hint.resource.version) fail('not_found');
    if(r.data.archived_at!==null) fail('archived');
    try {resolveCanvasSelection(hint,r.data.html,r.data.duration_ms);} catch {fail('stale_selection');}
  }
}
