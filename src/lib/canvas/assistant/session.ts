import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { resolveCanvasSelection } from '../resolve-selection';
import { executionOwner } from './outcome';
import { resolveBindingChallenge } from '../media/binding-challenge';
import { MediaEvidence,mediaInput } from './media-reader';
import { capabilities,collectionReceipt,CollectionSources,exactSnapshot } from './collection';
import { cursor, fail, listInput, readInput, savedReceipt, ScreenError, sourcePage, uuid, version, writeInput, type Receipt,type Submission } from './contract';
import type { ScreenStore } from './store';

const page=z.object({items:z.array(z.object({canvas_id:uuid,title:z.string().max(200),head_version:version})).max(100),next_cursor:cursor.nullable()});
const workspace=z.object({actor_id:uuid,site_id:uuid,role:z.enum(['owner','admin','collaborator','marketing']),blocked_screens:z.array(z.string()),location_restricted:z.literal(false),canvas_features:z.object({editor:z.boolean(),assistant:z.boolean(),media:z.boolean()})});

/** Never serialize this object: the store is a request-local user delegation.
 * Only references/fingerprint and the Canvas operation link are durable. */
export class ScreenSession {
  private reads=new Set<number>();
  private step=0;
  private listed=new Set<string>();
  private stopWrites=false;
  private evidence:MediaEvidence;
  private collection:CollectionSources;
  readonly host: 'canvases'|'assets'|'contentCreator';
  constructor(readonly store:ScreenStore,readonly request:Submission,readonly instanceId:string) {this.host=request.hint?.screen_key??'canvases';this.collection=new CollectionSources(store,request.site_id);this.evidence=new MediaEvidence(store,request.site_id);}
  private scope() {return {p_site_id:this.request.site_id,p_request_id:this.request.request_id};}
  async inspect(releasing=false) {
    const s=this.request,h=s.hint,resource=h?.resource;
    await this.store.verify();
    const [state,scope]=await Promise.all([this.store.rpc('inspect_screen_turn',this.scope()),this.store.rpc('read_workspace_screen_scope',{p_site_id:s.site_id})]);
    if(state?.status!==(releasing?'completed':'running')) fail('forbidden');
    const access=workspace.safeParse(scope);
    if(!access.success || access.data.actor_id!==this.store.actor || access.data.site_id!==s.site_id || !state || state.instance_id!==this.instanceId ||
      state.node_id!==(s.instance_node_id??null) || state.fingerprint!==s.fingerprint) fail('forbidden');
    if(this.host==='assets') {
      if((await this.store.rpc('read_screen_assistant_features',{p_site_id:s.site_id}))?.assistant!==true) fail('forbidden');
    } else if(!access.data.canvas_features.editor || !access.data.canvas_features.assistant) fail('forbidden');
    const blocked=new Set(['owner','admin'].includes(access.data.role)?[]:access.data.blocked_screens);
    if ([this.host,'aiWorkspace','robots',...(resource?.kind==='canvas'?['canvases']:[])].some(k=>blocked.has(k))) fail('forbidden');
    const refs=h?.selection.flatMap(r=>r.kind==='asset'?[r.id]:[])??[];
    if(resource?.kind==='asset') refs.push(resource.id);
    if(refs.length && blocked.has('assets')) fail('forbidden');
    const allowed=new Set<string>();
    if(!h) {
      const listed=await this.store.rpc('canvas_collection',{p_site_id:s.site_id,p_limit:1});
      const caps=capabilities.safeParse(listed?.permissions);if(!caps.success) fail('unavailable');
      await this.collection.recheck();
      // Already-returned titles are private context too. Before re-delivery,
      // check current row visibility in one bounded, user-scoped metadata query.
      if(this.listed.size && !await this.store.visibleCanvases(s.site_id,[...this.listed])) fail('forbidden');
      allowed.add('list_canvases');allowed.add('read_canvas');
      if(!s.screen_read_only && !this.stopWrites && (caps.data.update || caps.data.insert)) allowed.add('write_on_canvas');
      return {allowed,caps:caps.data,receipt:state.receipt===null?undefined:collectionReceipt(state.receipt)};
    }
    const assets=refs.length? await this.store.assets(s.site_id,[...new Set(refs)]):[];
    let receipt:Receipt|undefined;
    if(state.receipt!==null) {
      if(resource?.kind!=='canvas') fail('forbidden');
      // Never expose journal denial as confirmation of a saved result.
      receipt=savedReceipt(state.receipt,resource.id);
    }
    allowed.add('read_screen_context');
    if(resource?.kind==='asset') return {allowed,summary:{...h,assets}};
    if(resource?.kind!=='canvas') fail('forbidden');
    const original=await exactSnapshot(this.store,s.site_id,resource.id,resource.version);
    const current=receipt && receipt.version!==resource.version?await exactSnapshot(this.store,s.site_id,resource.id,receipt.version):original;
    if(current.archived_at!==null) fail('archived');
    const mediaEnabled=access.data.canvas_features.media && !blocked.has('assets');
    await this.evidence.recheck(mediaEnabled);
    const selected=h.selection.flatMap(r=>r.kind==='asset'?[]:[r.kind==='layer'?r.id:r.layer_id]);
    if(mediaEnabled && await this.evidence.available(current,selected)) allowed.add('read_canvas_media_references');
    let summary;try{summary={...resolveCanvasSelection(h,original.html,original.duration_ms),...(assets.length?{assets}:{})};} catch {fail('stale_selection');}
    allowed.add('read_canvas');
    if(!s.screen_read_only && current.permissions.update && !this.stopWrites && current.version===current.head_version) allowed.add('write_on_canvas');
    return {allowed,receipt,summary,current};
  }
  hasMediaSample(){return this.evidence.hasFrame();}
  async mediaSample(){
    if(!this.evidence.hasFrame())return;
    const {allowed,current}=await this.inspect();if(!allowed.has('read_canvas_media_references')||!current)fail('forbidden');
    return this.evidence.frame(current);
  }
  async readMedia(raw:unknown) {
    const a=mediaInput.safeParse(raw),target=this.request.hint?.resource;
    if(!a.success) fail('invalid_input');
    if(target?.kind!=='canvas' || target.id!==a.data.canvas_id) fail('forbidden');
    const {allowed,current}=await this.inspect();if(!allowed.has('read_canvas_media_references') || current?.version!==a.data.version)fail('forbidden');
    return this.evidence.read(a.data,this.request.hint?.view.playhead_ms);
  }
  async read(raw:unknown) {
    const s=this.request.hint?.resource,parsed=readInput.safeParse(raw);
    if(!parsed.success) fail('invalid_input');
    const input=parsed.data;
    if(!s) {await this.inspect();return this.collection.read(input);}
    if(s?.kind!=='canvas' || input.canvas_id!==s.id || (input.offset && !input.version)) fail('invalid_input');
    const {current}=await this.inspect();
    if(!current || (input.version!==undefined && input.version!==current.version)) fail('stale_selection');
    const result=sourcePage(current,input.offset??0,input.max_chars??8000);this.reads.add(current.version);return result;
  }
  private async authorizeWrite(raw:unknown) {
    const s=this.request.hint?.resource;
    const {allowed,current,caps}=await this.inspect();
    if(this.stopWrites || this.request.screen_read_only) fail('forbidden');
    let command;
    if(!s && caps) {
      if(!allowed.has('write_on_canvas')) fail('forbidden');
      command=await this.collection.validate(raw,caps);
    } else {
      const parsed=writeInput.safeParse(raw); if(!parsed.success) fail('invalid_input');
      if(s?.kind!=='canvas' || parsed.data.canvas_id!==s.id || !current?.permissions.update) fail('forbidden');
      if(!allowed.has('write_on_canvas') || parsed.data.expected_version!==current.version) throw new ScreenError('version_conflict',current.head_version);
      if(!this.reads.has(current.version)) fail('stale_selection');
      command=parsed.data;
    }
    return {command,current};
  }
  async write(raw:unknown) {
    const s=this.request.hint?.resource;
    const {command,current}=await this.authorizeWrite(raw);
    if(Buffer.byteLength(JSON.stringify(command))>524288) fail('payload_too_large');
    if(++this.step>10) fail('quota_exceeded');
    try {
      // The host allocates one step/operation. Only an attested, nonterminal prepare
      // permits one more call; transport errors are never a reason to resend.
      const args={...this.scope(),p_step:this.step,p_operation_id:randomUUID(),p_command:command,p_owner:executionOwner(this.store,this.request)};
      const dispatch=()=>this.store.rpc('write_screen_canvas',args);
      let result=await dispatch();
      const context={actor:this.store.actor,site:args.p_site_id,operation:args.p_operation_id};
      const prepared=await resolveBindingChallenge(result,context,async verdict=>{
        await this.authorizeWrite(command);
        return this.store.attestBindings ? this.store.attestBindings(verdict) : false;
      }).catch((error:unknown)=>{
        if(error instanceof ScreenError) throw error;
        fail('unavailable');
      });
      if(prepared) {
        await this.authorizeWrite(command);
        result=await dispatch();
        if(result && typeof result==='object' && Object.hasOwn(result,'binding_required')) fail('unavailable');
      }
      return !s?collectionReceipt(result,command):savedReceipt(result,s.id,current!.version);
    } catch(e) {
      this.stopWrites=true;
      if(e instanceof ScreenError) throw e;
      fail('unknown_outcome');
    }
  }
  async list(raw:unknown) {
    const input=listInput.safeParse(raw);if(!input.success) fail('invalid_input');
    const {allowed}=await this.inspect();if(!allowed.has('list_canvases')) fail('forbidden');
    const {query='',limit=20,cursor:before}=input.data;
    const projected=page.safeParse(await this.store.rpc('canvas_collection',{p_site_id:this.request.site_id,p_query:query,p_limit:limit,
      p_status:'active',p_before_id:before?.id??null,p_before_updated_at:before?.updated_at??null}));
    if(!projected.success) fail('unavailable');for(const row of projected.data.items) this.listed.add(row.canvas_id);
    if(this.listed.size>200) fail('quota_exceeded');return projected.data;
  }
}
