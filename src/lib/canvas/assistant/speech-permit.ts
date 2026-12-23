import 'server-only';
import { createHash } from 'node:crypto';
import { assertAppsPublicKey } from '../../database/apps-public-key';
import { fail, uuid } from './contract';

// The restricted issuer can authorize a digest but cannot debit, read media,
// or impersonate a user. Never forward the grant itself to this endpoint.
export async function authorizeCardSpeech(actor:string,args:Record<string,unknown>,signal:AbortSignal) {
  try {
    const origin=process.env.NEXT_PUBLIC_SUPABASE_URL;
    const token=process.env.CANVAS_SPEECH_ISSUER_JWT;
    const key=process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';
    if(!origin || new URL(origin).origin!==origin || !origin.startsWith('https://') ||
      (process.env.SUPABASE_URL && process.env.SUPABASE_URL!==origin) || !token || token.length>16384 ||
      !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token))fail('transcription_unavailable');
    assertAppsPublicKey(key);
    const claims=JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString());
    if(claims.role!=='canvas_speech_issuer' || !Number.isSafeInteger(claims.exp) || claims.exp<=Date.now()/1000)fail('transcription_unavailable');
    const result=await fetch(`${origin}/rest/v1/rpc/authorize_canvas_card_speech`,{
      method:'POST',redirect:'error',credentials:'omit',cache:'no-store',signal:AbortSignal.any([signal,AbortSignal.timeout(6000)]),
      headers:{apikey:key,Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
      body:JSON.stringify({p_actor:uuid.parse(actor),p_site_id:uuid.parse(args.p_site_id),p_request_id:uuid.parse(args.p_request_id),
        p_digest:createHash('sha256').update(uuid.parse(args.p_grant)).digest('hex')}),
    });
    if(!result.ok || await result.json()!==true)fail('transcription_unavailable');
  } catch {fail('transcription_unavailable');}
}
