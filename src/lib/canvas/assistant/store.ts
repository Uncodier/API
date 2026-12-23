import { createHash } from 'node:crypto';
import { executionOwner,ownerHash } from './outcome';
import { createClient } from '@supabase/supabase-js';
import { assertAppsPublicKey } from '@/lib/database/apps-public-key';
import { dbResult, fail, ScreenError, uuid, type Submission } from './contract';
import type { BindingAttestation } from '../media/binding-challenge';
import type { PriorAttempt } from './speech-retry';

export interface ScreenStore {
  actor: string;
  verify(): Promise<void>;
  previousAttempt?(site:string,instance:string,action:string):Promise<PriorAttempt|undefined>;
  downloadVideo?(key:string,size:number,signal:AbortSignal):Promise<Uint8Array>;
  attestBindings?(args: BindingAttestation): Promise<boolean>;
  rpc(name:string, args:Record<string,unknown>): Promise<any>;
  visibleCanvases(siteId:string,ids:string[]):Promise<boolean>;
  assets(siteId:string,ids:string[]): Promise<{id:string;name:string;file_type:string}[]>;
}
/** Only this closure holds the credential. No cookies, queues, refresh tokens,
 * auth metadata headers, API keys, shared singleton, or workflow serialization. */
export async function delegatedStore(request:Request):Promise<ScreenStore> {
  const authorization=request.headers.get('authorization');
  if (!authorization || !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(authorization) || authorization.length>16384 || request.headers.has('x-api-key')) fail('unauthorized');
  const token=authorization.slice(7);
  let subject:string;
  try { const claims=JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString('utf8'));
    if(claims.role!=='authenticated' || claims.is_anonymous===true) fail('unauthorized');subject=uuid.parse(claims.sub);
  } catch {fail('unauthorized');}
  const url=process.env.NEXT_PUBLIC_SUPABASE_URL, key=process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) fail('unavailable');
  try {assertAppsPublicKey(key);} catch {fail('unavailable');}
  const db=createClient(url,key,{auth:{autoRefreshToken:false,persistSession:false,detectSessionInUrl:false},
    global:{headers:{Authorization:authorization},fetch:(target,options)=>fetch(target,{...options,redirect:'error',cache:'no-store',signal:AbortSignal.any([request.signal,AbortSignal.timeout(6000)])})}});
  async function actorId() {
    const {data,error}=await db.auth.getUser(authorization!.slice(7));
    if(error && (!error.status || error.status>=500)) fail('unavailable');
    if(error || data.user?.role!=='authenticated' || data.user.is_anonymous!==false || data.user.id!==subject) fail('unauthorized');
    return data.user.id;
  }
  const actor=await actorId();
  return {actor,verify:async()=>{if(await actorId()!==actor) fail('unauthorized');},
    previousAttempt:async(site,instance,action)=>{
      // Do not filter out intervening turns, other actors or uncertain results.
      const {data,error}=await db.from('instance_logs')
        .select('id,user_id,protected:details->>lead_bulk_user_session,status:details->>status,fingerprint:details->>canvas_retry_fingerprint')
        .eq('site_id',site).eq('instance_id',instance).eq('log_type','user_action').eq('trusted_user_action',true)
        .order('created_at',{ascending:false}).order('id',{ascending:false}).limit(2);
      if(error || data?.length!==2 || data[0].id!==action || data[0].user_id!==actor)return;
      const prior=data[1];
      if(prior.user_id!==actor || prior.protected!=='true' || prior.status!=='failed' || typeof prior.fingerprint!=='string')return;
      return {id:prior.id,fingerprint:prior.fingerprint};
    },
    downloadVideo:async(key,size,signal)=>{
      if(!Number.isInteger(size)||size<1||size>16777216||!/^[a-f0-9-]{36}\/[a-f0-9-]{36}\/[a-f0-9]{64}\.(mp4|webm)$/.test(key))fail('asset_unavailable');
      const opts={cache:'no-store',redirect:'error',signal} satisfies RequestInit;
      const {data,error}=await db.storage.from('canvas-sources').download(key,{},opts).asStream();
      if(error||!data)fail('asset_unavailable');
      const bytes=new Uint8Array(size), reader=data.getReader();let offset=0;
      try {
        for(;;){const {done,value}=await reader.read();if(done)break;
          if(offset+value.length>size){await reader.cancel();fail('asset_unavailable');}
          bytes.set(value,offset);offset+=value.length;}
      } finally {reader.releaseLock();}
      if(offset!==size)fail('asset_unavailable');return bytes;
    },
    attestBindings:async args=>{
      if(args.p_actor!==actor) return false;
      const {attestScreenBindings}=await import('../media/attest-bindings');
      return attestScreenBindings(args,url,request.signal);
    },
    rpc:async(name,args)=>{
      if(name==='begin_screen_canvas_speech') {
        const {authorizeCardSpeech}=await import('./speech-permit');
        await authorizeCardSpeech(actor,args,request.signal);
      }
      const {data,error}=await db.rpc(name,args);
      if (error) {
        if (error.code==='42501' || error.code==='P0002') fail('forbidden');
        if (error.code==='22023') fail('invalid_input');
        // Known deployment absence or rejected permission never selects an alternative RPC.
        if(error.code==='PGRST202' || error.code==='42883') fail('unavailable');
        if(name==='begin_native_canvas_speech'||name==='begin_screen_canvas_speech')fail('transcription_unconfirmed');
        if(name==='admit_screen_turn' || name==='write_screen_canvas' || name==='write_native_canvas' || name==='finish_screen_turn') fail('unknown_outcome');
        fail('unavailable');
      }
      return dbResult(data);
    },visibleCanvases:async(site,ids)=>{
      const {data,error}=await db.from('canvases').select('id').eq('site_id',site).is('archived_at',null).in('id',ids);
      return !error && data?.length===ids.length && data.every(r=>ids.includes(r.id));
    },assets:async(site,ids)=>{
      const {data,error}=await db.from('assets').select('id,name,file_type').eq('site_id',site).in('id',ids);
      if(error) fail('unavailable');
      if(!data || data.length!==ids.length || data.some(r=>!ids.includes(r.id) || typeof r.name!=='string' || typeof r.file_type!=='string')) fail('not_found');
      return data.map(r=>({id:r.id,name:r.name.slice(0,96).replace(/[\x00-\x1f]/g,' '),file_type:r.file_type.slice(0,80).replace(/[^-a-z0-9.+/]/gi,'')}));
    }};
}
export async function claimTurn(store:ScreenStore,s:Submission) {
  try { return await store.rpc('admit_screen_turn',{p_site_id:s.site_id,p_request_id:s.request_id,p_instance_id:s.instance_id??null,p_node_id:s.instance_node_id??null,
    p_screen:s.hint?.screen_key??'collection',p_resource_id:s.hint?.resource.id??s.site_id,p_version:s.hint?.resource.kind==='canvas'?s.hint.resource.version:null,
    p_read_only:s.screen_read_only || s.hint?.resource.kind==='asset',p_fingerprint:s.fingerprint,p_owner_hash:ownerHash(executionOwner(store,s)),
    p_node_run_updated_at:s.node_run_updated_at??null,
    p_run_prompt_hash:s.node_run_updated_at?createHash('sha256').update(s.message).digest('hex'):null,
    p_asset_refs:[...new Set(s.hint?.selection.flatMap(r=>r.kind==='asset'?[r.id]:[])??[])]}); } catch(e) {
    if(e instanceof ScreenError) throw e;
    fail('unknown_outcome');
  }
}
