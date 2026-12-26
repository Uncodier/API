import { CreditService } from '../billing/CreditService';
import { transcribeAudioBuffer, type TranscribeAudioInput } from './transcribeAudio';
import { getAzureTranscriptionConfig } from './azure-transcription-config';
import { getExecutionRouting, resolveExecutionRouting, resolveCustomerDispatch, type ExecutionRoutingReference } from './customer-routing';

export class TranscriptionPreflightError extends Error {
  constructor(readonly code:'transcription_disabled'|'transcription_unavailable'|'timing_unavailable') {super(code);}
}

/** Payer and model come from the host, never from a tool argument. Check before reading private bytes. */
export async function prepareAssistantTranscription(siteId:string, timed:boolean, pinned?:ExecutionRoutingReference) {
  const active=getExecutionRouting(siteId);
  const route=pinned ?? active ?? {payer:'platform' as const,siteId};
  const matches=(current:ExecutionRoutingReference)=>current.siteId===siteId && current.payer===route.payer &&
    (route.payer==='platform' || (current.payer==='customer' && current.connectionId===route.connectionId &&
      current.credentialVersion===route.credentialVersion && current.policyVersion===route.policyVersion));
  if(!siteId || route.siteId!==siteId || (active && !matches(active)))throw new TranscriptionPreflightError('transcription_disabled');
  async function checkRoute() {
    const current=await resolveExecutionRouting(siteId).catch(()=>{throw new TranscriptionPreflightError('transcription_unavailable');});
    if(!matches(current))throw new TranscriptionPreflightError('transcription_disabled');
  }
  await checkRoute();
  // The current customer adapter returns text, not segment timestamps.
  if(timed && route.payer==='customer')throw new TranscriptionPreflightError('timing_unavailable');
  const env={...process.env};
  let model:string;
  try {
    model=route.payer==='customer' ? (await resolveCustomerDispatch(route,'transcription')).modelId
      : getAzureTranscriptionConfig(env).deployment;
  } catch {throw new TranscriptionPreflightError('transcription_unavailable');}
  let started=false;
  return {checkRoute, async run(input:Omit<TranscribeAudioInput,'executionRouting'|'timedSegments'>,recheck?:()=>Promise<void>) {
    if(started)throw Error('Transcription already attempted');
    started=true;
    if(!input.buffer.length || input.buffer.length>25*1024*1024)throw Error('Invalid audio size');
    const verify=async()=>{await recheck?.();await checkRoute();input.signal?.throwIfAborted();};
    input.signal?.throwIfAborted();
    const price=CreditService.PRICING.AUDIO_TRANSCRIPTION;
    await CreditService.requireCredits(siteId,price);
    await verify();
    const charge=await CreditService.deductCredits(siteId,price,'audio_transcription','Audio transcription via AI',
      input.operationId ? {operation_id:input.operationId} : {});
    if(charge?.success!==true)throw Error('Transcription charge unconfirmed');
    await verify();
    const result=await transcribeAudioBuffer({...input,timedSegments:timed,executionRouting:route},env);
    if(!result.success || !result.text || result.model!==model)throw Error('Transcription unconfirmed');
    return result;
  }};
}
