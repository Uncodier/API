import {rolloutEnabled,routingStorageEnabled} from '../../integrations/openrouter/types';
import {resolveCustomerDispatch,resolveExecutionRouting,type ExecutionRoutingReference} from '../../services/ai/customer-routing';
import {getAzureTranscriptionConfig} from '../../services/ai/azure-transcription-config';
import {transcribeAudioBuffer} from '../../services/ai/transcribeAudio';
import type {PrepareSpeech} from './worker';

/** No customer credential, model or payer rebinding. A disabled route never
 * falls back to platform Azure. No credentials or provider bodies in jobs. */
export const prepareCanvasSpeech:PrepareSpeech=async(siteId,policy)=>{
  if(process.env.CANVAS_MEDIA_PAID_ENABLED!=='true'||!routingStorageEnabled()||policy.payer==='none')return null;
  const route:ExecutionRoutingReference=policy.payer==='customer'?{siteId,payer:'customer',connectionId:policy.connectionId,
    credentialVersion:policy.credentialVersion,policyVersion:policy.policyVersion}:{siteId,payer:'platform'};
  // Freeze the validated Azure endpoint/deployment for this single dispatch.
  const env={...process.env};
  const verify=async()=>{
    if(process.env.CANVAS_MEDIA_PAID_ENABLED!=='true'||!routingStorageEnabled())return false;
    const current=await resolveExecutionRouting(siteId);
    if(route.payer==='platform')return current.payer==='platform'&&getAzureTranscriptionConfig(env).deployment===policy.model;
    return rolloutEnabled()&&current.payer==='customer'&&current.connectionId===route.connectionId&&current.policyVersion===route.policyVersion&&
      current.credentialVersion===route.credentialVersion&&(await resolveCustomerDispatch(route,'transcription')).modelId===policy.model;
  };
  if(!await verify())return null;
  return async(buffer,operationId)=>{
    if(!await verify())throw Error('Pinned route unavailable.');
    const result=await transcribeAudioBuffer({buffer,contentType:'audio/wav',executionRouting:route,operationId},env);
    if(!result.success||!result.text||result.model!==policy.model)throw Error('Transcription not confirmed.');return result.text;
  };
};
