import { randomBytes, randomUUID } from 'node:crypto';
import { audioToTextTool } from '@/app/api/agents/tools/audioToText/assistantProtocol';
import { CreditService } from '../../billing/CreditService';
import { prepareAssistantTranscription } from '../assistant-transcription';
import { getExecutionRouting, resolveExecutionRouting, resolveCustomerDispatch } from '../customer-routing';
import { fetchAudioBuffer, transcribeAudioBuffer } from '../transcribeAudio';

jest.mock('../customer-routing',()=>({getExecutionRouting:jest.fn(),resolveExecutionRouting:jest.fn(),resolveCustomerDispatch:jest.fn()}));
jest.mock('../transcribeAudio',()=>({fetchAudioBuffer:jest.fn(),transcribeAudioBuffer:jest.fn()}));
jest.mock('../../billing/CreditService',()=>({CreditService:{PRICING:{AUDIO_TRANSCRIPTION:0.1},requireCredits:jest.fn(),deductCredits:jest.fn()}}));

const original=process.env,site=randomUUID(),route={siteId:site,payer:'platform' as const};
const customer={siteId:site,payer:'customer' as const,connectionId:randomUUID(),credentialVersion:1,policyVersion:1};
const audio={buffer:Buffer.alloc(54*32000,1),contentType:'audio/wav'};
beforeEach(()=>{
  jest.resetAllMocks();
  process.env={...original,AZURE_OPENAI_TRANSCRIPTION_ENDPOINT:'https://fixture.openai.azure.com',
    AZURE_OPENAI_TRANSCRIPTION_API_KEY:randomBytes(32).toString('hex'),AZURE_OPENAI_TRANSCRIPTION_DEPLOYMENT:'speech-test'};
  jest.mocked(getExecutionRouting).mockReturnValue(route);
  jest.mocked(resolveExecutionRouting).mockResolvedValue(route);
  jest.mocked(fetchAudioBuffer).mockResolvedValue(audio);
  jest.mocked(CreditService.deductCredits).mockResolvedValue({success:true});
  jest.mocked(transcribeAudioBuffer).mockResolvedValue({success:true,model:'speech-test',text:'Speech'});
});
afterEach(()=>{process.env=original;});

it('uses the same tariff for audio_to_text and timed speech; one dispatch per operation',async()=>{
  const audio_url='https://media.example.invalid/clip.wav';
  await expect(audioToTextTool(site).execute({audio_url})).resolves.toEqual({success:true,text:'Speech'});
  const speech=await prepareAssistantTranscription(site,true,route);
  process.env.AZURE_OPENAI_TRANSCRIPTION_DEPLOYMENT='changed-after-preflight';
  const operationId=randomUUID();
  await speech.run({...audio,operationId});
  expect(jest.mocked(transcribeAudioBuffer).mock.calls[1][1]?.AZURE_OPENAI_TRANSCRIPTION_DEPLOYMENT).toBe('speech-test');
  await expect(speech.run({...audio,operationId})).rejects.toThrow('already attempted');
  const charges=jest.mocked(CreditService.deductCredits).mock.calls;
  expect(charges.map(([id,cost,type])=>[id,cost,type])).toEqual(Array(2).fill([site,0.1,'audio_transcription']));
  expect(charges[1][4]).toEqual({operation_id:operationId});
  expect(JSON.stringify(charges)).not.toContain(audio_url);
  expect(jest.mocked(transcribeAudioBuffer).mock.calls.map(([input])=>input)).toEqual([
    {...audio,executionRouting:route},{...audio,operationId,executionRouting:route},
  ]);
});
it('supports customer text without Azure and rejects unsupported timing before spending',async()=>{
  process.env={NODE_ENV:'test'};
  jest.mocked(getExecutionRouting).mockReturnValue(customer);
  jest.mocked(resolveExecutionRouting).mockResolvedValue(customer);
  jest.mocked(resolveCustomerDispatch).mockResolvedValue({modelId:'vendor/speech',apiKey:randomBytes(32).toString('hex'),contextLength:null});
  jest.mocked(transcribeAudioBuffer).mockResolvedValue({success:true,model:'vendor/speech',text:'Speech'});
  await expect(prepareAssistantTranscription(site,true,customer)).rejects.toMatchObject({code:'timing_unavailable'});
  expect(CreditService.deductCredits).not.toHaveBeenCalled();
  const speech=await prepareAssistantTranscription(site,false,customer);
  await speech.run(audio);
  expect(transcribeAudioBuffer).toHaveBeenCalledWith(expect.objectContaining({executionRouting:customer}),expect.anything());
});
it('never replays a lost debit or calls the provider after cancellation',async()=>{
  const speech=await prepareAssistantTranscription(site,true,route);
  jest.mocked(CreditService.deductCredits).mockRejectedValueOnce(Error('Lost response'));
  await expect(speech.run(audio)).rejects.toThrow('Lost response');
  await expect(speech.run(audio)).rejects.toThrow('already attempted');
  const stopped=await prepareAssistantTranscription(site,true,route);
  await expect(stopped.run({...audio,signal:AbortSignal.abort()})).rejects.toThrow();
  expect(CreditService.deductCredits).toHaveBeenCalledTimes(1);
  expect(transcribeAudioBuffer).not.toHaveBeenCalled();
});
