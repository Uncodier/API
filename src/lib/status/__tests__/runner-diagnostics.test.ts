import { getAllHealthHandlers } from '../handler-registry';
import { persistProbeRun } from '../persist-status';
import { probeCommandOptions, runChecksOnly, validateCriticalSystems } from '../run-probes';
import { buildHealthResponse, type SystemHealthResponse } from '../types';

jest.mock('@/lib/status/handler-registry', () => ({ getAllHealthHandlers: jest.fn() }));
jest.mock('@/lib/status/persist-status', () => ({ persistProbeRun: jest.fn() }));

const originalEnv = process.env;
beforeEach(() => {
  process.env = { NODE_ENV: 'test' };
  jest.clearAllMocks();
});
afterEach(() => { process.env = originalEnv; });

function failures(...results: Array<Pick<SystemHealthResponse, 'systemKey' | 'checks' | 'degradedReasons'>>) {
  jest.mocked(getAllHealthHandlers).mockReturnValue(results.map(result => ({
    systemKey: result.systemKey, label: result.systemKey,
    runCheck: async () => buildHealthResponse({ ...result, status: 'down', label: result.systemKey,
      latencyMs: 1, summary: 'Observed failure' }),
  })));
}

it('forces diagnostics on CI, respecting explicit strict mode even on GitHub', () => {
  expect(probeCommandOptions({ ...process.env, CI: 'true', STATUS_PROBE_TRIGGER: 'manual' }))
    .toEqual({ trigger: 'github_push', ciLenient: true });
  expect(probeCommandOptions({ ...process.env, GITHUB_ACTIONS: 'true', STATUS_PROBE_TRIGGER: 'cron_hourly',
    STATUS_PROBE_CI_LENIENT: 'false' })).toEqual({ trigger: 'github_push', ciLenient: false });
  expect(probeCommandOptions({ ...process.env, STATUS_PROBE_TRIGGER: 'manual' }))
    .toEqual({ trigger: 'manual', ciLenient: false });
  expect(() => probeCommandOptions({ ...process.env, STATUS_PROBE_TRIGGER: 'unknown' })).toThrow();
});

it('reports missing runner configuration as unverified, not successful or a production outage', async () => {
  failures(
    { systemKey: 'redis', checks: { configured: false, tracking: { status: 'up' } } },
    { systemKey: 'ai_text', checks: {}, degradedReasons: ['no_providers_configured'] },
    { systemKey: 'ai_portkey', checks: {}, degradedReasons: ['no_providers_configured'] },
    { systemKey: 'ai_text_continuation', checks: { continuationRouteRegistered: true } },
  );
  const { systems } = await runChecksOnly('github_push');
  expect(systems.map(s => s.status)).toEqual(Array(4).fill('skipped'));
  expect(validateCriticalSystems(systems).ok).toBe(false);
  const production = await runChecksOnly('cron_hourly');
  expect(production.systems.map(s => s.status)).toEqual(Array(4).fill('down'));
  expect(persistProbeRun).not.toHaveBeenCalled();
});

it('preserves observed failures even on a runner without service configuration', async () => {
  failures(
    { systemKey: 'redis', checks: { configured: false, recordings: { status: 'down' } } },
    { systemKey: 'ai_text', checks: { observedFailure: true } },
    { systemKey: 'ai_text_continuation', checks: { continuationRouteRegistered: false } },
    { systemKey: 'database_main', checks: {} },
  );
  const { systems } = await runChecksOnly('github_push');
  expect(systems.map(s => s.status)).toEqual(Array(4).fill('down'));
  expect(validateCriticalSystems(systems, { ciLenient: true }).ok).toBe(false);
});