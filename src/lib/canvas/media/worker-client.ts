import {createClient} from '@supabase/supabase-js';
import {assertAppsPublicKey} from '../../database/apps-public-key';

/** Only a purpose-specific role. Never download a source using service_role.
 * The signed worker JWT is verified by the gateway and SQL/Storage grants. */
export function canvasWorkerClient(){
  const key=process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY||process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY||'';
  const token=process.env.CANVAS_MEDIA_WORKER_JWT;
  assertAppsPublicKey(key);
  if(!token||token.length>16384||!/^[-\w]+\.[-\w]+\.[-\w]+$/.test(token))throw Error('Worker unavailable.');
  const claims=JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString('utf8'));
  if(claims.role!=='canvas_media_worker'||!Number.isSafeInteger(claims.exp)||claims.exp<=Date.now()/1000)throw Error('Worker unavailable.');
  const origin=new URL(process.env.NEXT_PUBLIC_SUPABASE_URL??'');
  if(origin.protocol!=='https:'||origin.username||origin.password||origin.pathname!=='/'||origin.search||origin.hash)throw Error('Worker unavailable.');
  // Tenant routing and usage receipt stores must not point at a different project.
  if(process.env.SUPABASE_URL && new URL(process.env.SUPABASE_URL).origin!==origin.origin)throw Error('Worker project mismatch.');
  return createClient(origin.origin,key,{accessToken:async()=>token,global:{fetch:(input,init)=>{
    const url=new URL(String(input));
    const rpc=init?.method==='POST'&&/^\/rest\/v1\/rpc\/canvas_media_(claim|probe|begin_window|complete|halt)$/.test(url.pathname);
    const object=init?.method==='GET'&&/^\/storage\/v1\/object\/canvas-sources\/[\da-f-]{36}\/[\da-f-]{36}\/[\da-f]{64}\.[a-z0-9]{1,8}$/.test(url.pathname);
    if(url.origin!==origin.origin||url.search||url.hash||(!rpc&&!object))throw Error('Worker scope denied.');
    return fetch(input,{...init,redirect:'error',cache:'no-store',signal:init?.signal??AbortSignal.timeout(30000)});
  }}});
}
