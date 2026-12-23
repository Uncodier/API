import { createHash } from 'node:crypto';
import { fail } from './contract';

type Target = {site:string; instance:string; actor:string; action:string; id:string; version:number; layer:string};
export type PriorAttempt = {id:string; fingerprint:string};

// A terminal failure can precede tool selection. Once a speech operation
// starts, bind the retry to the same output kind as well as the same clip.
export function retryFingerprint(target:Target,mode?:'transcript'|'classic'|'bold') {
  const {site,instance,actor,action,id,version,layer}=target;
  const task=mode===undefined?'unstarted':mode==='transcript'?'transcript':'captions';
  return createHash('sha256').update(JSON.stringify(['canvas-retry:v1',site,instance,actor,action,id,version,layer,task])).digest('hex');
}

export function verifySpeechRetry(target:Target,mode:'transcript'|'classic'|'bold',prior?:PriorAttempt) {
  if(!prior || prior.id===target.action)fail('speech_retry_unverified');
  const previous={...target,action:prior.id};
  if(prior.fingerprint!==retryFingerprint(previous,mode) && prior.fingerprint!==retryFingerprint(previous)) {
    fail('speech_retry_unverified');
  }
}