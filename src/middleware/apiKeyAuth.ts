import { NextRequest, NextResponse } from 'next/server';
import type { NextFetchEvent } from 'next/server';
import { ApiKeyService } from '@/lib/services/api-keys/ApiKeyService';
import { recordTelemetry } from '@/lib/status/telemetry';
import { enforceRequestRateLimit } from '@/lib/security/request-rate-limit';
import { extractApiKeyCredential, isServiceApiKeyCredential, isWebMailCredential } from '@/lib/security/api-key-credential';

function positiveIntegerSetting(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function sanitizedForwardHeaders(request: Request): Headers {
  const headers = new Headers(request.headers);
  headers.delete('x-api-key-data');
  headers.delete('x-auth-user-id');
  headers.delete('x-auth-validated');
  headers.delete('x-required-scope');
  return headers;
}

export function requiredApiKeyScope(
  pathname: string,
  method: string,
): string | null {
  if (method === 'GET' && pathname.endsWith('/health')) return null;
  if (pathname.startsWith('/api/integrations/outstand/conversations')) {
    return method === 'GET' ? 'read' : 'write';
  }
  if (pathname === '/api/agents/tools/sendChannelMessage' || pathname === '/api/agents/tools/sendOutreachMessage'
    || pathname === '/api/agents/sales/dueInvoices') {
    return 'write';
  }
  if (
    pathname.startsWith('/api/ai/')
    || pathname === '/api/analyze'
    || pathname.startsWith('/api/site/analyze')
    || pathname.startsWith('/api/site/tester')
    || pathname === '/api/public/image/sign'
    || /^\/api\/public\/(image|video|icon|summary)\/prompt\//.test(pathname)
  ) {
    return 'ai:generate';
  }
  return null;
}

async function recordAuthTelemetry(
  event: Pick<NextFetchEvent, 'waitUntil'> | undefined,
  ...args: Parameters<typeof recordTelemetry>
): Promise<void> {
  const telemetry = Promise.resolve().then(() => recordTelemetry(...args)).catch(() => {
    console.warn('[API Key Auth] Telemetry failed');
  });
  if (event) {
    try {
      event.waitUntil(telemetry);
      return;
    } catch {
      console.warn('[API Key Auth] Telemetry lifecycle registration failed');
    }
  }
  // Direct callers without a Next.js lifecycle must not leave work orphaned.
  await telemetry;
}

export async function apiKeyAuth(req: NextRequest, event?: Pick<NextFetchEvent, 'waitUntil'>) {
  try {
    // CORS validation and authentication are independent. A browser Origin
    // never grants access to a private API route.
    const apiKey = extractApiKeyCredential(req);

    if (!apiKey) {
      return NextResponse.json(
        {
          success: false,
          error: {
            code: 'UNAUTHORIZED',
            message: 'API key is required for server-to-server requests'
          }
        },
        { status: 401 }
      );
    }

    // Primero verificar si es el SERVICE_API_KEY para servicios internos
    const mailRoute = req.nextUrl.pathname === '/api/internal/transactional-email';
    if (mailRoute ? await isWebMailCredential(apiKey) : await isServiceApiKeyCredential(apiKey)) {
      const limited = await enforceRequestRateLimit(req, {
        namespace: 'service-api-key',
        identity: 'service-key',
        limit: positiveIntegerSetting(
          'SERVICE_API_KEY_REQUESTS_PER_MINUTE',
          5_000,
        ),
        windowSeconds: 60,
        failClosed: true,
      });
      if (limited) return limited;
      await recordAuthTelemetry(event, 'api_auth', 'up', 'Service API Key used', 5);
      // API key de servicio válida, dar acceso completo
      const serviceKeyData = {
        id: 'service-key',
        name: 'Internal Service Key',
        scopes: ['*'], // Acceso completo
        isService: true
      };
      
      const requestHeaders = sanitizedForwardHeaders(req);
      if (!mailRoute) requestHeaders.set('x-api-key-data', JSON.stringify(serviceKeyData));
      
      return NextResponse.next({
        request: {
          headers: requestHeaders,
        },
      });
    }

    if (mailRoute) return NextResponse.json({ success: false }, { status: 401 });
    // Si no es el SERVICE_API_KEY, validar contra la base de datos
    const startTime = Date.now();
    const { isValid, keyData } = await ApiKeyService.validateApiKey(apiKey);
    const latency = Date.now() - startTime;

    if (!isValid || !keyData) {
      await recordAuthTelemetry(event, 'api_auth', 'up', 'Invalid API key rejected', latency);
      return NextResponse.json(
        {
          success: false,
          error: {
            code: 'INVALID_API_KEY',
            message: 'Invalid or expired API key'
          }
        },
        { status: 401 }
      );
    }
    const principalLimited = await enforceRequestRateLimit(req, {
      namespace: 'api-key-principal',
      identity: keyData.id,
      limit: positiveIntegerSetting(
        'API_KEY_PRINCIPAL_REQUESTS_PER_MINUTE',
        600,
      ),
      windowSeconds: 60,
      failClosed: true,
    });
    if (principalLimited) return principalLimited;

    await recordAuthTelemetry(event, 'api_auth', 'up', 'Valid DB API key', latency);
    const requiredScope = requiredApiKeyScope(
      req.nextUrl.pathname,
      req.method.toUpperCase(),
    );
    if (
      requiredScope
      && !keyData.scopes?.includes(requiredScope)
      && !keyData.scopes?.includes('*')
    ) {
      return NextResponse.json(
        {
          success: false,
          error: {
            code: 'INSUFFICIENT_SCOPE',
            message: `This operation requires the '${requiredScope}' scope`,
          },
        },
        { status: 403 },
      );
    }

    // Añadir información de la API key a la request para uso posterior
    const requestHeaders = sanitizedForwardHeaders(req);
    requestHeaders.set('x-api-key-data', JSON.stringify(keyData));
    
    return NextResponse.next({
      request: {
        headers: requestHeaders,
      },
    });
  } catch {
    console.error('[API Key Auth] Error in API key authentication');
    await recordAuthTelemetry(event, 'api_auth', 'down', 'API key authentication failed', 0);
    return NextResponse.json(
      {
        success: false,
        error: {
          code: 'AUTH_ERROR',
          message: 'Error processing API key authentication'
        }
      },
      { status: 500 }
    );
  }
} 