import { redactUserText } from '@/lib/harness/security';
import { sanitizeTelemetryText } from '@/app/api/cron/shared/step-telemetry-sanitize';
import { renderCloudHtml } from './inspect-renderer';
import { saveCloudScreenshot, type CloudViewport } from './inspect-storage';
import { describeCloudScreenshot } from './inspect-vision';
import type { CloudRevision, CloudScope } from './types';

/** Keep the text receipt small. Never put screenshot bytes into the assistant's tool transcript. */
function summarize(entries: string[]) {
  const lines: string[] = [];
  for (const entry of entries) {
    const line = redactUserText(sanitizeTelemetryText(entry)).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').slice(0, 400);
    if (Buffer.byteLength(JSON.stringify([...lines, line])) > 1600) break;
    lines.push(line);
  }
  return lines;
}

export async function inspectCloudRevision(scope: CloudScope, revision: CloudRevision, viewport: CloudViewport,
  authorize: () => Promise<void>, operationId: string) {
  const { screenshot, ...events } = await renderCloudHtml(revision.content, viewport);
  await authorize();
  // Storage and image interpretation can fail independently of a successful capture.
  // Keep this load's diagnostics rather than asking the agent to render again.
  const digest = await saveCloudScreenshot(revision.file_id, revision.version, viewport, screenshot).catch(() => null);
  await authorize();
  const visual = await describeCloudScreenshot(screenshot, { siteId: scope.siteId, operationId, authorize });
  return {
    file_id: revision.file_id, version: revision.version, sha256: revision.sha256, viewport,
    screenshot_status: digest ? 'saved' : 'captured_not_stored',
    screenshot_url: digest ? `/api/robots/instance/${scope.instanceId}/cloud-files/${revision.file_id}?version=${revision.version}&format=screenshot&viewport=${viewport}&digest=${digest}` : null,
    visual, console: summarize(events.console), page_errors: summarize(events.page_errors),
    failed_requests: summarize(events.failed_requests),
    coverage: 'Initial viewport only; network disabled. Diagnostics are bounded samples from this load.',
  };
}