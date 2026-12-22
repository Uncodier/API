import { buildHealthResponse, type SystemHealthHandler } from '@/lib/status/types';
import { probeHttpRoute } from '@/lib/status/probe-base-url';

const statusPath = '/api/agents/tools/requirement_status';
const supervisorPath = '/api/agents/supervisor';

export const agentsHandler: SystemHealthHandler = {
  systemKey: 'agents',
  label: 'Agents API',
  probePath: statusPath,
  async runCheck() {
    const start = Date.now();
    // Omit requirement_id to stop before any read. The connector catalog requires a user session.
    const validation = await probeHttpRoute(statusPath, {
      method: 'GET',
      expectedStatuses: [400],
      validateResponse: (body, headers) => {
        if (!headers.get('content-type')?.includes('application/json')) return false;
        const result = JSON.parse(body);
        return result?.success === false && result.error === 'requirement_id is required';
      },
    });
    const supervisor = await probeHttpRoute(supervisorPath, {
      method: 'GET', expectedStatuses: [405],
    });
    const latencyMs = Date.now() - start;
    const ok = validation.ok && supervisor.ok;
    return buildHealthResponse({
      systemKey: 'agents',
      label: 'Agents API',
      status: ok ? 'up' : 'down',
      latencyMs,
      summary: ok ? 'Agents negative route contracts verified; execution unverified' : 'Agents route contract checks failed',
      checks: {
        verification: 'contract',
        functionalVerified: false,
        supervisorMethodContract: supervisor.ok,
        sampleRoutes: [
          { path: statusPath, status: validation.status, expectedStatuses: [400], ok: validation.ok },
          { path: supervisorPath, status: supervisor.status, expectedStatuses: [405], ok: supervisor.ok },
        ],
      },
      probePath: statusPath,
    });
  },
};
