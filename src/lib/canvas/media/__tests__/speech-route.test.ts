import {randomUUID} from 'node:crypto';
import {prepareCanvasSpeech} from '../speech';
import {resolveCustomerDispatch,resolveExecutionRouting} from '../../../services/ai/customer-routing';
import {transcribeAudioBuffer} from '../../../services/ai/transcribeAudio';
jest.mock('../../../services/ai/customer-routing',()=>({resolveExecutionRouting:jest.fn(),resolveCustomerDispatch:jest.fn()}));
jest.mock('../../../services/ai/transcribeAudio',()=>({transcribeAudioBuffer:jest.fn()}));
jest.mock('../../../services/ai/azure-transcription-config',()=>({getAzureTranscriptionConfig:()=>({deployment:'synthetic-test'})}));
const site=randomUUID(),operation=randomUUID();
const platform={payer:'platform' as const,model:'synthetic-test'},customer={payer:'customer' as const,model:'customer-model',connectionId:randomUUID(),credentialVersion:1,policyVersion:1};
beforeEach(()=>{jest.clearAllMocks();process.env.CANVAS_MEDIA_PAID_ENABLED='true';process.env.OPENROUTER_ROUTING_STORAGE_READY='true';process.env.CUSTOMER_OPENROUTER_ENABLED='true'});
afterEach(()=>{delete process.env.CANVAS_MEDIA_PAID_ENABLED;delete process.env.OPENROUTER_ROUTING_STORAGE_READY;delete process.env.CUSTOMER_OPENROUTER_ENABLED});
it('does not switch a customer to platform, or send after route revocation',async()=>{
  const resolved={...customer,siteId:site};jest.mocked(resolveExecutionRouting).mockResolvedValue(resolved);jest.mocked(resolveCustomerDispatch).mockResolvedValue({modelId:customer.model} as never);
  expect(await prepareCanvasSpeech(site,platform)).toBeNull();const send=await prepareCanvasSpeech(site,customer);expect(send).not.toBeNull();
  jest.mocked(resolveExecutionRouting).mockResolvedValue({payer:'platform',siteId:site});await expect(send!(Buffer.alloc(4),operation)).rejects.toThrow();
  expect(transcribeAudioBuffer).not.toHaveBeenCalled();
});
it('requires affirmative payer/model/rollout and passes immutable operation ID without new dispatch on failure',async()=>{
  jest.mocked(resolveExecutionRouting).mockResolvedValue({payer:'platform',siteId:site});
  expect(await prepareCanvasSpeech(site,{...platform,model:'unavailable'})).toBeNull();expect(await prepareCanvasSpeech(site,{payer:'none'})).toBeNull();
  const send=await prepareCanvasSpeech(site,platform);jest.mocked(transcribeAudioBuffer).mockResolvedValue({success:false});
  const wav=Buffer.alloc(2);await expect(send!(wav,operation)).rejects.toThrow();expect(transcribeAudioBuffer).toHaveBeenCalledTimes(1);
  expect(transcribeAudioBuffer).toHaveBeenCalledWith({buffer:wav,contentType:'audio/wav',executionRouting:{siteId:site,payer:'platform'},operationId:operation},expect.anything());
  delete process.env.CANVAS_MEDIA_PAID_ENABLED;await expect(send!(wav,operation)).rejects.toThrow();expect(transcribeAudioBuffer).toHaveBeenCalledTimes(1);
});
