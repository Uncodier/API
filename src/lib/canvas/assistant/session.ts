import { captionWrite, combinedSource, speechInput, type StagedCaptions } from './caption-edit';
import { workspaceClip, workspaceVideos } from './timed-captions';
import type { LiveOptions } from './live-speech';
import { SourceRanges } from './source-ranges';
import { checkCanvasEdit } from './render-check';
import { CanvasPreview, previewInput, storyboardInput, compositionInput } from './preview';
import { CanvasBrandKit } from './brand-kit';
import { compileComponent } from './components';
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
  private reads=new SourceRanges(524288);
  private preview=new CanvasPreview();
  private brand:CanvasBrandKit;
  private previewSignal?:AbortSignal;
  enablePreview(signal:AbortSignal){this.previewSignal=signal;}
  private step=0;
  private speech?:{routing:LiveOptions['routing'];signal:AbortSignal};
  private attempted=false;
  private processing=false;
  private staged?:StagedCaptions;
  private recheckSpeech?:()=>Promise<void>;
  enableInteractiveSpeech(routing:LiveOptions['routing'],signal:AbortSignal) {
    if(!this.speech && this.host==='contentCreator' && routing.siteId===this.request.site_id) {
      this.speech={routing,signal};
    }
  }
  hasCaptions(){return !!this.staged;}
  private layers() {
    return this.request.hint!.selection.flatMap(r=>r.kind==='asset'?[]:[r.kind==='layer'?r.id:r.layer_id]);
  }
  private listed=new Set<string>();
  private stopWrites=false;
  private evidence:MediaEvidence;
  private collection:CollectionSources;
  readonly host: 'canvases'|'assets'|'contentCreator';
  constructor(readonly store:ScreenStore,readonly request:Submission,readonly instanceId:string) {
    this.host=request.hint?.screen_key??'canvases';this.collection=new CollectionSources(store,request.site_id);
    this.evidence=new MediaEvidence(store,request.site_id);this.brand=new CanvasBrandKit(store,request.site_id);
  }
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
    await this.brand.recheck(!blocked.has('assets'));
    const allowReview=()=>{
      for(const name of ['preview_canvas','preview_canvas_storyboard','inspect_canvas_composition','canvas_component_library'])allowed.add(name);
      if(!blocked.has('assets'))allowed.add('get_brand_kit');
    };
    if(!h) {
      const listed=await this.store.rpc('canvas_collection',{p_site_id:s.site_id,p_limit:1});
      const caps=capabilities.safeParse(listed?.permissions);if(!caps.success) fail('unavailable');
      await this.collection.recheck();
      // Already-returned titles are private context too. Before re-delivery,
      // check current row visibility in one bounded, user-scoped metadata query.
      if(this.listed.size && !await this.store.visibleCanvases(s.site_id,[...this.listed])) fail('forbidden');
      allowed.add('list_canvases');allowed.add('read_canvas');
      if(this.collection.active || state.receipt || (!s.screen_read_only && caps.data.insert && !this.stopWrites))allowReview();
      if(!s.screen_read_only && !this.stopWrites && (caps.data.update || caps.data.insert)) allowed.add('write_on_canvas');
      if(this.brand.canPrepare && !state.receipt && allowed.has('get_brand_kit') && allowed.has('write_on_canvas'))allowed.add('prepare_canvas_asset');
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
    const mediaEnabled=!blocked.has('assets');
    await this.evidence.recheck(mediaEnabled);
    const selected=this.layers();
    if(mediaEnabled && await this.evidence.available(current,selected)) allowed.add('read_canvas_media_references');
    let summary;try{summary={...resolveCanvasSelection(h,original.html,original.duration_ms),...(assets.length?{assets}:{})};} catch {fail('stale_selection');}
    allowed.add('read_canvas');
    allowReview();
    if(!s.screen_read_only && current.permissions.update && !this.stopWrites && current.version===current.head_version) allowed.add('write_on_canvas');
    if(this.brand.canPrepare && !this.staged && !receipt && allowed.has('get_brand_kit') && allowed.has('write_on_canvas'))allowed.add('prepare_canvas_asset');
    if(this.host==='contentCreator') {
      const {items,doc}=workspaceVideos(original.html,selected);
      if(doc.managed)Object.assign(summary,{stage:{width:doc.width,height:doc.height,duration_ms:doc.durationMs},
        video_count:items.length,videos:items.slice(0,32),videos_truncated:items.length>32});
    }
    const eligible=this.speech && !refs.length && !blocked.has('assets') && !s.screen_read_only &&
      current.permissions.update && original.html.includes('data-workspace-video');
    if(this.recheckSpeech){
      if(!eligible || (!receipt && current.head_version!==resource.version))fail('forbidden');
      await this.recheckSpeech();
    }
    const speechAllowed=!!(eligible && !receipt && !this.step && allowed.has('write_on_canvas'));
    if(speechAllowed && !this.attempted)allowed.add('transcribe_canvas_video');
    return {allowed,receipt,summary,current,speechAllowed};
  }
  async transcribe(raw:unknown) {
    const input=speechInput.safeParse(raw);
    if(!input.success)fail('invalid_input');
    const {mode,layer_id}=input.data;
    const {current,allowed}=await this.inspect();
    const live=this.speech;
    if(!live || !current || this.attempted || !allowed.has('transcribe_canvas_video'))fail('forbidden');
    // A card has no authenticated preceding Ask action to reconcile.
    if(input.data.operation==='retry') {
      this.attempted=true;
      fail('speech_retry_unverified');
    }
    const clip=workspaceClip(current.html,layer_id,this.layers());
    if(mode!=='transcript' && (current.bytes>96000 || clip.doc.layers.length>=512))fail('payload_too_large');
    this.attempted=true;this.processing=true;
    const check=async()=>{
      live.signal.throwIfAborted();
      if(!(await this.inspect()).speechAllowed)fail('transcription_disabled');
    };
    try {
      await check();
      const {liveSpeech}=await import('./live-speech');
      const speech=await liveSpeech(this.store,{...this.scope(),p_owner:executionOwner(this.store,this.request)},
        {id:current.canvas_id,version:current.version},clip,{routing:live.routing,assertActive:async()=>live.signal.throwIfAborted()},check,live.signal,mode);
      this.recheckSpeech=speech.recheckSource;
      if(speech.mode==='transcript')return {text:speech.text,saved:false};
      this.staged={layer:clip.clip.id,style:speech.mode,lines:speech.lines};
      return {saved:false,layer_id:clip.clip.id,items:speech.lines.map(({from,to,text})=>({timeline_from_ms:from,timeline_to_ms:to,text}))};
    } finally {this.processing=false;}
  }
  private async previewTarget(state?:Awaited<ReturnType<ScreenSession['inspect']>>){
    const {allowed,current,caps,receipt}=state??await this.inspect();
    if(!allowed.has('preview_canvas'))fail('forbidden');
    const active=receipt?{id:receipt.canvas_id,version:receipt.version}:this.collection.active;
    const row=current??(active?await exactSnapshot(this.store,this.request.site_id,active.id,active.version):undefined);
    if(row?.archived_at)fail('archived');
    const writable=allowed.has('write_on_canvas') && !this.staged && !receipt;
    return {row,edit:writable && (!caps || caps.update),create:!!caps?.insert && writable};
  }
  async brandKit(raw:unknown){
    if(!(await this.inspect()).allowed.has('get_brand_kit'))fail('forbidden');
    return this.brand.read(raw);
  }
  async prepareAsset(raw:unknown){
    if(this.preview.hasFrame())fail('preview_pending');
    const check=async()=>{
      this.previewSignal?.throwIfAborted();
      const state=await this.inspect();
      if(!state.allowed.has('prepare_canvas_asset'))fail('forbidden');
      const {row,create,edit}=await this.previewTarget(state);
      if(row? !edit || !row.permissions.update || row.version!==row.head_version : !create)fail('forbidden');
    };
    await check();return this.brand.prepare(raw,check);
  }
  async component(raw:unknown){
    if(!(await this.inspect()).allowed.has('canvas_component_library'))fail('forbidden');
    return compileComponent(raw,this.brand.tokens);
  }
  async previewCanvas(raw:unknown,mode:'single'|'sheet'|'inspect'='single'){
    const schema=mode==='inspect'?compositionInput:mode==='sheet'?storyboardInput:previewInput;
    const input=schema.safeParse(raw);if(!input.success)fail('invalid_input');
    return this.preview.request(input.data,await this.previewTarget(),(row,changes)=>{
      if(this.request.hint)this.reads.requireRead(row,changes);
      else this.collection.requirePreviewRead(row,changes);
    },mode==='inspect');
  }
  hasPreview(){return this.preview.hasFrame();}
  discardPreview(){this.preview.clear();}
  hasMediaSample(){return this.preview.hasFrame() || this.evidence.hasFrame();}
  async mediaSample(){
    if(this.preview.hasFrame())return this.preview.frame(()=>this.previewTarget(),this.previewSignal);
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
    const result=sourcePage(current,input.offset??0,input.max_chars??8000);this.reads.record(current,result);return result;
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
      this.reads.requireRead(current,parsed.data.action==='patch'?parsed.data.changes:undefined);
      checkCanvasEdit(parsed.data,current.html);
      command=parsed.data;
    }
    return {command,current};
  }
  async write(raw:unknown) {
    if(this.preview.hasFrame())fail('preview_pending');
    const s=this.request.hint?.resource;
    if(this.processing)fail('forbidden');
    const staged=this.staged;
    if(staged){
      const {current,allowed}=await this.inspect();
      const parsed=captionWrite.safeParse(raw);
      if(!current || !allowed.has('write_on_canvas') || !parsed.success || parsed.data.canvas_id!==current.canvas_id ||
        parsed.data.expected_version!==current.version)fail('stale_selection');
      this.reads.requireRead(current);
      const html=combinedSource(current,parsed.data,staged,this.layers(),this.request.request_id);
      raw={action:'replace',canvas_id:current.canvas_id,expected_version:current.version,html,summary:parsed.data.summary??'Add timed captions'};
    }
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
      const receipt=!s?collectionReceipt(result,command):savedReceipt(result,s.id,current!.version);
      if(staged){
        this.stopWrites=true;
        try {
          const saved=await this.inspect();
          if(!receipt.changed || JSON.stringify(saved.receipt)!==JSON.stringify(receipt) || saved.current?.html!==command.html)fail('unknown_outcome');
        } catch {fail('unknown_outcome');}
      }
      return receipt;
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
