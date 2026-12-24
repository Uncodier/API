import { assistantFeature } from '@/lib/harness/assistant-features';
import { BoundToolSet, type ToolRequest } from '../router/tool-routing-policy';
import type { ToolRun } from '@/lib/services/tool-execution-context';
import { revisionTools } from '@/lib/canvas/assistant/revision-access';
import { canvasOperation } from '@/lib/canvas/assistant/operation';

type Scope = { siteId: string; userId: string; instanceId: string; actionId?: string };

/** Register native operations, never credentials. The editor selection, RLS,
 * version checks and write journal belong to the resource implementation. */
export function createCanvasTools(scope: Scope, request?: ToolRequest, run?: ToolRun): BoundToolSet[] {
  const { siteId, userId, instanceId, actionId } = scope;
  if (request) {
    if (run || !actionId || request.siteId !== siteId || request.userId !== userId ||
        request.instanceId !== instanceId || request.actionId !== actionId) return [];
    return [new BoundToolSet('canvas', scope, request.inspect, { restricted: request.restricted, operation: canvasOperation })];
  }
  // No live request or private content in a durable run. This explicitly delegated
  // check returns only a persistible status and reauthorizes at dispatch.
  if (!run || !assistantFeature('revision', process.env)) return [];
  return [new BoundToolSet('canvasRevision', scope, revisionTools(scope, run))];
}
