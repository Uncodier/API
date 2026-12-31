import { createHash } from 'node:crypto';
import { z } from 'zod';
import { fail, uuid } from './contract';

type Target = {site:string; instance:string; actor:string; action:string; id:string; version:number; layer:string};
const attempt=z.object({id:uuid,fingerprint:z.string().regex(/^[a-f0-9]{64}$/)}).strict();

// A terminal failure can precede tool selection. Once a speech operation
// starts, bind the retry to the same output kind as well as the same clip.
export function retryFingerprint(target:Target,mode?:'transcript'|'classic'|'bold') {
  const {site,instance,actor,action,id,version,layer}=target;
  const task=mode===undefined?'unstarted':mode==='transcript'?'transcript':'captions';
  return createHash('sha256').update(JSON.stringify(['canvas-retry:v1',site,instance,actor,action,id,version,layer,task])).digest('hex');
}

export function verifySpeechRetry(target:Target,mode:'transcript'|'classic'|'bold',evidence:unknown) {
  if(evidence==='charged')fail('speech_retry_charged');
  if(evidence==='claimed')fail('speech_retry_pending');
  const parsed=attempt.safeParse(evidence);
  if(!parsed.success || parsed.data.id===target.action)fail('speech_retry_unverified');
  const prior=parsed.data;
  const previous={...target,action:prior.id};
  if(prior.fingerprint!==retryFingerprint(previous,mode) && prior.fingerprint!==retryFingerprint(previous)) {
    fail('speech_retry_unverified');
  }
}