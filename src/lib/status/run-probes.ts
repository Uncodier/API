import { getAllHealthHandlers } from '@/lib/status/handler-registry';
import { persistProbeRun } from '@/lib/status/persist-status';
import {
  CRITICAL_CI_KEYS,
  CRITICAL_SYSTEM_KEYS,
  isCriticalFailure,
  type ProbeRunResult,
  type ProbeTrigger,
  type SystemHealthResponse,
} from '@/lib/status/types';

const CONCURRENCY = 5;

async function runPool<T, R>(
  items: T[],
  fn: (item: T) => Promise<R>,
  concurrency: number,
): Promise<R[]> {
  const results: R[] = [];
  let index = 0;
  async function worker() {
    while (index < items.length) {
      const i = index++;
      results[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

// Missing runner configuration cannot establish an outage. Retain actual queue
// failures and independent HTTP failures even if the runner lacks credentials.
function runnerDiagnostic(result: SystemHealthResponse): SystemHealthResponse {
  if (result.status !== 'down' || result.checks.observedFailure === true) return result;
  const missingRedis = result.systemKey === 'redis' && result.checks.configured === false
    && ![result.checks.tracking, result.checks.recordings].some(queue =>
      queue && typeof queue === 'object' && 'status' in queue && ['down', 'degraded'].includes(String(queue.status)));
  const missingText = !process.env.OPENROUTER_API_KEY?.trim() && (
    (['ai_text', 'ai_portkey'].includes(result.systemKey) && result.degradedReasons?.includes('no_providers_configured'))
    || (result.systemKey === 'ai_text_continuation' && result.checks.continuationRouteRegistered === true));
  if (!missingRedis && !missingText) return result;
  return { ...result, status: 'skipped', checks: { ...result.checks, verification: 'unverified' },
    summary: `Not verified in CI: ${missingRedis ? 'REDIS_URL' : 'OPENROUTER_API_KEY'} not configured on runner` };
}

export async function runChecksOnly(trigger: ProbeTrigger): Promise<{
  systems: SystemHealthResponse[];
  durationMs: number;
}> {
  const start = Date.now();
  const handlers = getAllHealthHandlers();

  const systems = await runPool(handlers, async (handler) => {
    try {
      const result = await handler.runCheck({ useCache: false });
      return trigger === 'github_push' ? runnerDiagnostic(result) : result;
    } catch (err) {
      return {
        systemKey: handler.systemKey,
        label: handler.label,
        status: 'down' as const,
        checkedAt: new Date().toISOString(),
        latencyMs: 0,
        summary: err instanceof Error ? err.message : 'Handler threw',
        checks: {},
        error: {
          code: 'HANDLER_ERROR',
          message: err instanceof Error ? err.message : String(err),
        },
      } satisfies SystemHealthResponse;
    }
  }, CONCURRENCY);

  return { systems, durationMs: Date.now() - start };
}

export async function runProbes(trigger: ProbeTrigger): Promise<ProbeRunResult> {
  const { systems, durationMs } = await runChecksOnly(trigger);
  return persistProbeRun(trigger, systems, durationMs);
}

/** A runner must never impersonate a scheduled or manual production monitor. */
export function probeCommandOptions(env: NodeJS.ProcessEnv) {
  const ci = env.CI === 'true' || env.GITHUB_ACTIONS === 'true';
  const trigger = ci ? 'github_push' : env.STATUS_PROBE_TRIGGER || 'github_push';
  if (trigger !== 'github_push' && trigger !== 'manual' && trigger !== 'cron_hourly') {
    throw new Error('Invalid STATUS_PROBE_TRIGGER');
  }
  const ciLenient = env.STATUS_PROBE_CI_LENIENT === undefined ? ci : env.STATUS_PROBE_CI_LENIENT === 'true';
  return { trigger: trigger as ProbeTrigger, ciLenient };
}

export function validateCriticalSystems(
  systems: SystemHealthResponse[],
  options?: { ciLenient?: boolean },
): {
  ok: boolean;
  failures: string[];
  warnings: string[];
} {
  const strictKeys = CRITICAL_SYSTEM_KEYS;
  const ciKeys = options?.ciLenient ? CRITICAL_CI_KEYS : strictKeys;

  const failures = systems
    .filter((s) => isCriticalFailure(s, ciKeys))
    .map((s) => `${s.systemKey}:${s.status} — ${s.summary}`);

  const warnings =
    options?.ciLenient === true
      ? systems
          .filter((s) => isCriticalFailure(s, strictKeys) && !isCriticalFailure(s, ciKeys))
          .map((s) => `${s.systemKey}:${s.status} — ${s.summary}`)
      : [];

  return { ok: failures.length === 0, failures, warnings };
}
