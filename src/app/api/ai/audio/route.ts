import { NextRequest, NextResponse } from 'next/server';
import { synthesizeSpeech, TTSServiceError, TTSProvider as Provider, TTSAudioFormat } from '@/lib/services/ai/tts-service';
import { AZURE_TTS_MAX_CHARS, DEFAULT_AZURE_TTS_DEPLOYMENT, DEFAULT_AZURE_TTS_VOICE } from '@/lib/services/ai/azure-tts-config';
import { TTS_VOICES, TTS_LANGUAGES } from '@/lib/services/ai/speech-options';
import { canAccessSite } from '@/lib/security/site-access';
import { resolveHttpExecutionRouting, withHttpExecutionRouting } from '@/lib/services/ai/customer-routing-http';
import {
  enforceRequestRateLimit,
  getAuthenticatedRateIdentity,
  isInternalServiceRequest,
} from '@/lib/security/request-rate-limit';

interface AudioRequestBody {
  native_from_tts_resource?: boolean;
  site_id?: string;
  text: string;
  voice?: string;
  language?: string;
  format?: TTSAudioFormat;
  provider?: Provider;
  model?: string;
  speed?: number;
}

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  try {
    const limited = await enforceRequestRateLimit(request, {
      namespace: 'ai-audio-principal',
      identity: getAuthenticatedRateIdentity(request),
      limit: isInternalServiceRequest(request) ? 120 : 20,
      windowSeconds: 60,
      failClosed: true,
    });
    if (limited) return limited;

    let body: AudioRequestBody;
    try { body = await request.json() as AudioRequestBody; } catch {
      return NextResponse.json({ error: 'Request body must be valid JSON' }, { status: 400 });
    }
    const { text, voice, language, format, provider, model, speed } = body || {};

    if (!text || typeof text !== 'string') {
      return NextResponse.json({ error: 'Parameter "text" is required' }, { status: 400 });
    }
    if (text.length > AZURE_TTS_MAX_CHARS) {
      return NextResponse.json({ error: 'Parameter "text" is too long' }, { status: 413 });
    }

    for (const value of [voice, language, format, provider, model]) {
      if (value !== undefined && typeof value !== 'string') {
        return NextResponse.json({ error: 'Audio options must be strings' }, { status: 400 });
      }
    }
    let routing;
    if (!body.site_id && request.headers.has('x-host-inference-routing')) {
      return NextResponse.json({ error: 'Site is required for pinned inference' }, { status: 400 });
    }
    if (body.site_id !== undefined) {
      if (typeof body.site_id !== 'string' || !await canAccessSite(request, body.site_id)) {
        return NextResponse.json({ error: 'Site access denied' }, { status: 403 });
      }
      routing = await resolveHttpExecutionRouting(request, body.site_id);
    }
    if (routing?.payer === 'customer' && !/^[A-Za-z0-9:_-]{1,128}$/.test(request.headers.get('Idempotency-Key') ?? '')) {
      return NextResponse.json({ error: 'Customer speech requires a stable Idempotency-Key' }, { status: 400 });
    }
    if (body.native_from_tts_resource !== undefined && (body.native_from_tts_resource !== true || !isInternalServiceRequest(request))) {
      return NextResponse.json({ error: 'Native resource selection requires service admission' }, { status: 403 });
    }
    const synthesize = () => synthesizeSpeech({ text, voice, language, format, provider, model, speed,
      nativeFromTtsResource: body.native_from_tts_resource,
      operationId: request.headers.get('Idempotency-Key') ?? undefined });
    const result = routing ? await withHttpExecutionRouting(request, routing, synthesize) : await synthesize();
    return new NextResponse(new Uint8Array(result.audio), {
      status: 200,
      headers: {
        'Content-Type': result.mimeType,
        'Content-Length': String(result.audio.length),
        'X-TTS-Provider': result.provider,
        'X-TTS-Text-Language': result.language ?? 'auto',
        ...(result.voice && result.model ? { 'X-TTS-Voice': result.voice, 'X-TTS-Model': result.model } : {}),
        ...(result.receiptEventId ? { 'X-Customer-Receipt-Event': result.receiptEventId } : {}),
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    const status = error instanceof TTSServiceError ? error.status : error instanceof SyntaxError ? 400 : 502;
    // Raw SDK errors can echo keys or input. Expose only our safe adapter errors.
    return NextResponse.json(
      { error: error instanceof TTSServiceError ? error.message : 'Failed to process audio request' },
      { status }
    );
  }
}

export async function GET() {
  return NextResponse.json({
    message: 'AI Audio (Text-to-Speech) API',
    usage: {
      method: 'POST',
      body: {
        text: 'string',
        voice: 'auto (default) or alloy, echo, fable, onyx, nova, shimmer',
        language: 'auto (default) or a BCP-47 speech locale, e.g. fr-CA, pt-PT or zh-TW; text must already be in this language',
        format: "'mp3' | 'pcm' | 'wav' | 'opus' | 'aac' | 'flac' (default: 'mp3')",
        provider: "'azure' (direct; normally omit)",
        model: 'optional Azure speech deployment name, not a gateway model ID',
        speed: 'optional number from 0.25 to 4, where supported'
      },
    },
    providers: ['azure'],
    defaults: {
      model: process.env.AZURE_TTS_DEPLOYMENT?.trim() ?? DEFAULT_AZURE_TTS_DEPLOYMENT,
      voice: process.env.AZURE_TTS_VOICE?.trim() ?? DEFAULT_AZURE_TTS_VOICE,
      language: 'auto',
    },
    options: { voices: ['auto', ...TTS_VOICES], languages: ['auto', ...TTS_LANGUAGES, 'fr-CA', 'pt-PT', 'zh-TW'], languagesAreExamples: true },
    env: {
      required: ['AZURE_TTS_ENDPOINT', 'AZURE_TTS_API_KEY'],
      optional: ['AZURE_TTS_DEPLOYMENT', 'AZURE_TTS_API_VERSION', 'AZURE_TTS_VOICE', 'AZURE_SPEECH_REGION', 'AZURE_SPEECH_KEY'],
    },
    notes: {
      routing: 'Calls Azure Speech for regional synthesis, otherwise Azure OpenAI. No gateway fallback or retries.',
      voices: 'Azure OpenAI voices are multilingual; do not use MAI/OpenRouter voice IDs.',
      language: 'Azure Speech selects voices from its regional catalog. Explicit locales must match; a provider, deployment or output format that cannot honor the locale fails instead of substituting another accent.',
      maxCharacters: AZURE_TTS_MAX_CHARS,
    }
  });
}


