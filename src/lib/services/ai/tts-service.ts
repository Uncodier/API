import { getAzureTtsConfig, AZURE_TTS_MAX_CHARS, TTSServiceError } from './azure-tts-config';
import { readResponseWithLimit } from '@/lib/security/limited-response';
import { normalizeSpeechVoice, normalizeSpeechLanguage } from './speech-options';
import { recordTelemetry } from '@/lib/status/telemetry';
import { getTtsObservationKey } from '@/lib/status/handlers/ai/passive-probes';
import { assertPlatformInference, getExecutionRouting, withExecutionRouting, type ExecutionRoutingReference } from './customer-routing';
import { synthesizeCustomerSpeech, validateCustomerSpeech } from './customer-audio';
import { selectRegionalSpeech, regionalSpeechRequest } from './azure-regional-speech';

export { TTSServiceError } from './azure-tts-config';
export type TTSProvider = 'azure' | 'openrouter';
export type TTSAudioFormat = 'mp3' | 'pcm' | 'wav' | 'opus' | 'aac' | 'flac';

export interface SpeechOptions {
  nativeFromTtsResource?: boolean;
  executionRouting?: ExecutionRoutingReference;
  operationId?: string;
  text: string; provider?: TTSProvider; voice?: string; language?: string; format?: TTSAudioFormat; model?: string; speed?: number;
}

/** Stale gateway/provider environment selectors cannot redirect speech traffic. */
export function resolveTTSProvider(provider?: string): TTSProvider {
  if (provider !== undefined && provider !== 'azure') {
    throw new TTSServiceError('Only direct Azure TTS is supported; omit provider or use azure', 400);
  }
  return 'azure';
}

const MIME_TYPES: Record<TTSAudioFormat, string> = {
  mp3: 'audio/mpeg', pcm: 'audio/pcm', wav: 'audio/wav', opus: 'audio/ogg', aac: 'audio/aac', flac: 'audio/flac',
};

export function ttsMimeType(format: TTSAudioFormat): string {
  return MIME_TYPES[format];
}

/** Shared validation lets tool callers reject bad input before charging credits. */
export function validateSpeechOptions(options: SpeechOptions) {
  if (getExecutionRouting()?.payer === 'customer') {
    const format = validateCustomerSpeech(options);
    return { provider: 'openrouter' as const, format,
      deployment: options.model ?? '', voice: options.voice, language: normalizeSpeechLanguage(options.language) };
  }
  assertPlatformInference('speech');
  const provider = resolveTTSProvider(options.provider);
  const format = options.format ?? 'mp3';
  if (typeof options.text !== 'string' || !options.text.trim() || options.text.length > AZURE_TTS_MAX_CHARS) {
    throw new TTSServiceError(`Speech input must contain 1 to ${AZURE_TTS_MAX_CHARS} characters`, 400);
  }
  if (!Object.hasOwn(MIME_TYPES, format)) {
    throw new TTSServiceError('Azure speech supports mp3, pcm, wav, opus, aac or flac', 400);
  }
  const { model, speed } = options;
  const voice = normalizeSpeechVoice(options.voice);
  const language = normalizeSpeechLanguage(options.language);
  if (model !== undefined && (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(model))) {
    throw new TTSServiceError('model must be an Azure speech deployment name, not a qualified gateway model ID', 400);
  }
  if (speed !== undefined && (!Number.isFinite(speed) || speed < 0.25 || speed > 4)) {
    throw new TTSServiceError('Speech speed must be between 0.25 and 4', 400);
  }
  const regional = language?.includes('-');
  if (regional && model) throw new TTSServiceError('An Azure OpenAI deployment cannot enforce a regional voice; omit model', 400);
  if (language && !model && (options.nativeFromTtsResource || regional || process.env.AZURE_SPEECH_REGION || process.env.AZURE_SPEECH_KEY)) {
    return { provider, format, regionalLanguage: language, deployment: 'azure-speech-neural',
      voice: voice ?? process.env.AZURE_TTS_VOICE?.trim(), language };
  }
  const config = getAzureTtsConfig();
  // Deployment aliases cannot identify the underlying model; Azure validates voice support.
  return { provider, format, config, deployment: model ?? config.deployment, voice: voice ?? config.voice, language };
}

/** Resolve the effective catalog voice before a caller reserves platform credits. */
export async function prepareSpeechOptions(options: SpeechOptions) {
  const selected = validateSpeechOptions(options);
  if (!selected.regionalLanguage) return { ...selected, native: undefined };
  const native = await selectRegionalSpeech(selected.regionalLanguage, selected.voice, selected.format, options.nativeFromTtsResource);
  return { ...selected, native, voice: native.voice, language: native.locale };
}

/** Direct Azure OpenAI data plane, with bounded output and no retries or account fallback. */
export async function synthesizeWithAzure(
  text: string, voice?: string, format: TTSAudioFormat = 'mp3', model?: string, speed?: number, language?: string,
): Promise<Buffer> {
  assertPlatformInference('speech');
  if (typeof window !== 'undefined') throw new TTSServiceError('Azure speech credentials are server-only', 503);
  const selected = await prepareSpeechOptions({ text, voice, format, model, speed, language });
  return sendAzureSpeech(selected, text, format, speed);
}

async function sendAzureSpeech(selected: Awaited<ReturnType<typeof prepareSpeechOptions>>, text: string, format: TTSAudioFormat, speed?: number) {
  if (typeof window !== 'undefined') throw new TTSServiceError('Azure speech credentials are server-only', 503);
  const request = selected.native ? regionalSpeechRequest(selected.native, text, speed) : (() => {
    if (!selected.config) throw new TTSServiceError('Missing Azure TTS configuration', 503);
    const url = new URL(`/openai/deployments/${encodeURIComponent(selected.deployment)}/audio/speech`, selected.config.origin);
    url.searchParams.set('api-version', selected.config.apiVersion);
    return { url, headers: { 'api-key': selected.config.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: text, model: selected.deployment, voice: selected.voice, response_format: format,
        ...(speed !== undefined ? { speed } : {}) }) };
  })();
  const start = Date.now();
  let observeFailure = true;
  try {
    const response = await fetch(request.url, {
      method: 'POST', headers: request.headers, body: request.body,
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      // Unsupported customer options/deployments are not evidence of an outage.
      observeFailure = ![400, 422].includes(response.status)
        && !(response.status === 404 && selected.config && selected.deployment !== selected.config.deployment);
      throw new TTSServiceError(`Azure TTS request failed (${response.status})`);
    }
    const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (contentType && !contentType.startsWith('audio/') && contentType !== 'application/octet-stream') {
      throw new TTSServiceError('Azure TTS returned a non-audio response');
    }
    const audio = await readResponseWithLimit(response, 32 * 1024 * 1024);
    if (!audio.length) throw new TTSServiceError('Azure TTS returned empty audio');
    await recordTelemetry(getTtsObservationKey(selected.deployment), 'up',
      'TTS returned validated nonempty audio', Date.now() - start).catch(() => {});
    return audio;
  } catch (error) {
    if (observeFailure) {
      await recordTelemetry(getTtsObservationKey(selected.deployment), 'down',
        'TTS provider request did not return valid audio', Date.now() - start).catch(() => {});
    }
    if (error instanceof TTSServiceError) throw error;
    // Upstream errors may echo input or keys. Never expose them or retry a billable request.
    throw new TTSServiceError('Azure TTS request failed or timed out; generation outcome may be uncertain');
  }
}

export async function synthesizeSpeech(options: SpeechOptions): Promise<{
  audio: Buffer; provider: TTSProvider; format: TTSAudioFormat; mimeType: string; language?: string;
  generationId?: string; receiptEventId?: string; voice?: string; model?: string;
}> {
  if (options.executionRouting) return withExecutionRouting(options.executionRouting, options.executionRouting.siteId,
    () => synthesizeSpeech({ ...options, executionRouting: undefined }));
  if (getExecutionRouting()?.payer === 'customer') return synthesizeCustomerSpeech(options);
  const provider = resolveTTSProvider(options.provider);
  const format = options.format ?? 'mp3';
  const selected = await prepareSpeechOptions(options);
  const audio = await sendAzureSpeech(selected, options.text, format, options.speed);
  return { audio, provider, format, mimeType: ttsMimeType(format), language: selected.language,
    voice: selected.voice, model: selected.deployment };
}
