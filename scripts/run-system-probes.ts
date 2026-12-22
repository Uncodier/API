#!/usr/bin/env npx tsx
/**
 * Run diagnostics. Only explicit non-CI manual/hourly runs publish status.
 * Usage: npm run status:probe
 *
 * CI (STATUS_PROBE_CI_LENIENT=true): fails only on database_main + env_core.
 * Strict (default for cron/manual): all CRITICAL_SYSTEM_KEYS including AI.
 */
import { probeCommandOptions, runChecksOnly, runProbes, validateCriticalSystems } from '../src/lib/status/run-probes';
import { sanitizePublicPayload } from '../src/lib/status/types';

async function main() {
  const { trigger, ciLenient } = probeCommandOptions(process.env);
  console.log(`[status:probe] Starting probes (trigger=${trigger}, ciLenient=${ciLenient})`);

  const result = trigger === 'github_push' ? await runChecksOnly(trigger) : await runProbes(trigger);
  const { systems, durationMs } = result;

  console.log(`[status:probe] Probe round finished in ${durationMs}ms`);
  for (const s of systems) {
    const flag = s.status === 'up' ? '✓' : s.status === 'skipped' ? '○' : '✗';
    console.log(`  ${flag} ${s.systemKey}: ${s.status} — ${sanitizePublicPayload(s.summary)}`);
  }

  console.log('runId' in result
    ? `[status:probe] Persisted run ${result.runId}`
    : '[status:probe] Diagnostics only; public status and history unchanged.');

  const { ok, failures, warnings } = validateCriticalSystems(systems, { ciLenient });

  if (warnings.length > 0) {
    console.warn('[status:probe] Non-blocking warnings (strict-only checks):');
    for (const w of warnings) {
      console.warn(`  ⚠ ${sanitizePublicPayload(w)}`);
    }
    console.warn(
      '[status:probe] Set GitHub secrets (AI keys, STATUS_PROBE_BASE_URL) and STATUS_PROBE_CI_LENIENT=false for full strict CI.',
    );
  }

  if (!ok) {
    console.error('[status:probe] Blocking failures:');
    for (const f of failures) {
      console.error(`  ✗ ${sanitizePublicPayload(f)}`);
    }
    process.exit(1);
  }

  console.log(`[status:probe] ${ciLenient ? 'Core CI' : 'Strict'} checks passed`);
}

main().catch((err) => {
  console.error('[status:probe] Fatal:', sanitizePublicPayload(err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
