import { fetchTwilioMedia, isTwilioMediaUrl } from '@/lib/services/twilio/fetchTwilioMedia';
import { recordTelemetry } from '@/lib/status/telemetry';
import { getTranscriptionObservationKey } from '@/lib/status/handlers/ai/passive-probes';
import { getAzureTranscriptionConfig } from './azure-transcription-config';
import { getExecutionRouting, withExecutionRouting, type ExecutionRoutingReference } from './customer-routing';
import { transcribeCustomerAudio } from './customer-audio';

const LOG_PREFIX = '[TranscribeAudio]';

class AzureTranscriptionHttpError extends Error {
  constructor(readonly status: number) { super('Azure transcription request failed'); }
}

export type TranscriptionAttempt = { provider: 'azure-direct'; model: string };

export interface TranscribeAudioInput {
  signal?: AbortSignal;
  executionRouting?: ExecutionRoutingReference;
  operationId?: string;
  buffer: Buffer;
  contentType?: string;
}

export interface TranscribeAudioResult {
  segments?: unknown;
  success: boolean;
  text?: string;
  provider?: string;
  model?: string;
  error?: string;
  usage?: Record<string, unknown>;
  generationId?: string;
}

/** Never route user audio through OpenRouter or fall back to another account. */
export function buildTranscriptionPlan(env: NodeJS.Dict<string> = process.env): TranscriptionAttempt[] {
  try {
    const config = getAzureTranscriptionConfig(env);
    return [{ provider: 'azure-direct', model: config.deployment }];
  } catch {
    return [];
  }
}

export function normalizeAudioMimeType(contentType?: string): string {
  const raw = (contentType || 'audio/mpeg').split(';')[0].trim().toLowerCase();
  if (raw === 'audio/mpeg' || raw === 'audio/mpga') return 'audio/mp3';
  if (raw === 'audio/x-wav' || raw === 'audio/wave') return 'audio/wav';
  if (raw === 'audio/x-m4a') return 'audio/m4a';
  if (raw === 'application/ogg') return 'audio/ogg';
  if (raw === 'application/octet-stream') return 'audio/ogg';
  return raw || 'audio/mpeg';
}

function audioFileExtension(mimeType: string): string {
  const formats: Record<string, string> = {
    'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/ogg': 'ogg',
    'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/m4a': 'm4a',
    'audio/flac': 'flac', 'audio/x-flac': 'flac', 'audio/aac': 'aac',
  };
  const format = formats[mimeType];
  if (!format) throw new Error('Unsupported Azure transcription audio format');
  return format;
}

async function runAttempt(
  attempt: TranscriptionAttempt,
  buffer: Buffer,
  mimeType: string,
  env: NodeJS.Dict<string>, signal?: AbortSignal
): Promise<{ text: string; segments?: unknown; usage?: Record<string, unknown>; generationId?: string }> {
  const config = getAzureTranscriptionConfig(env);
  const path = config.apiVersion === 'v1' || config.apiVersion === 'preview'
    ? '/openai/v1/audio/transcriptions'
    : `/openai/deployments/${encodeURIComponent(attempt.model)}/audio/transcriptions`;
  const url = new URL(path, config.origin);
  if (config.apiVersion !== 'v1') url.searchParams.set('api-version', config.apiVersion);
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(buffer)], { type: mimeType }), `audio.${audioFileExtension(mimeType)}`);
  form.append('model', attempt.model);
  // Gear and Canvas share one request format. gpt-transcribe only accepts JSON.
  form.append('response_format', 'json');
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'api-key': config.apiKey },
    body: form,
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new AzureTranscriptionHttpError(response.status);
  const data = await response.json() as { text?: string; segments?: unknown; usage?: Record<string, unknown> };
  const text = typeof data?.text === 'string' ? data.text.trim() : '';
  if (!text) throw new Error('Azure returned empty transcription');
  return { text, ...(data.segments !== undefined && {segments:data.segments}), usage: data.usage, generationId: response.headers.get('apim-request-id') || undefined };
}

export async function transcribeAudioBuffer(
  input: TranscribeAudioInput,
  env: NodeJS.Dict<string> = process.env
): Promise<TranscribeAudioResult> {
  if (input.executionRouting) return withExecutionRouting(input.executionRouting, input.executionRouting.siteId,
    () => transcribeAudioBuffer({ ...input, executionRouting: undefined }, env));
  const mimeType = normalizeAudioMimeType(input.contentType);
  if (getExecutionRouting()?.payer === 'customer') {
    return transcribeCustomerAudio(input.buffer, mimeType, input.operationId, input.signal);
  }
  const plan = buildTranscriptionPlan(env);

  if (plan.length === 0) {
    return {
      success: false,
      error: 'Azure transcription is not configured or invalid. Set AZURE_OPENAI_TRANSCRIPTION_DEPLOYMENT and Azure endpoint/API key credentials.',
    };
  }

  if (input.buffer.length === 0 || input.buffer.length > 25 * 1024 * 1024) {
    return { success: false, error: 'Audio must be non-empty and no larger than 25 MiB' };
  }

  const start = Date.now();
  let platformConfiguration = env === process.env;
  if (!platformConfiguration) {
    try {
      const selected = getAzureTranscriptionConfig(env);
      const platform = getAzureTranscriptionConfig();
      platformConfiguration = selected.origin === platform.origin && selected.apiKey === platform.apiKey &&
        selected.deployment === platform.deployment && selected.apiVersion === platform.apiVersion;
    } catch { /* Custom credentials cannot verify platform readiness. */ }
  }
  const observe = async (model: string, status: 'up' | 'down') => {
    if (!platformConfiguration) return;
    await recordTelemetry(getTranscriptionObservationKey(model), status,
      status === 'up' ? 'Transcription completed successfully' : 'Transcription request failed',
      Date.now() - start).catch(() => {});
  };
  for (const attempt of plan) {
    try {
      console.log(`${LOG_PREFIX} Attempting transcription via ${attempt.provider} (${attempt.model})...`);
      const result = await runAttempt(attempt, input.buffer, mimeType, env, input.signal);
      console.log(`${LOG_PREFIX} ${attempt.provider} transcription successful.`);
      await observe(attempt.model, 'up');
      return {
        success: true,
        ...result,
        provider: attempt.provider,
        model: attempt.model,
      };
    } catch (error) {
      // Only log the response status. Bodies can echo credentials or audio.
      const status = error instanceof AzureTranscriptionHttpError ? ` HTTP ${error.status}` : '';
      console.warn(`${LOG_PREFIX} ${attempt.provider} transcription failed.${status}`);
    }
  }

  await observe(plan[0].model, 'down');
  return {
    success: false,
    provider: plan[0].provider,
    model: plan[0].model,
    error: 'Configured audio transcription provider failed',
  };
}

export interface FetchAudioOptions {
  twilioAccountSid?: string;
  twilioAuthToken?: string;
  env?: NodeJS.Dict<string>;
}

export async function fetchAudioBuffer(
  audioUrl: string,
  options: FetchAudioOptions = {}
): Promise<{ buffer: Buffer; contentType: string }> {
  const env = options.env || process.env;

  if (isTwilioMediaUrl(audioUrl)) {
    const downloaded = await fetchTwilioMedia(
      audioUrl,
      {
        accountSid: options.twilioAccountSid,
        authToken: options.twilioAuthToken,
      },
      env
    );
    return {
      buffer: Buffer.from(downloaded.buffer),
      contentType: downloaded.contentType || 'audio/mpeg',
    };
  }

  const response = await fetch(audioUrl);
  if (!response.ok) {
    throw new Error(`Failed to fetch audio: ${response.status} ${response.statusText}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  return {
    buffer: Buffer.from(arrayBuffer),
    contentType: response.headers.get('content-type') || 'audio/mpeg',
  };
}
