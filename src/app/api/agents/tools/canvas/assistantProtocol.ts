import { assistantFeature } from '@/lib/harness/assistant-features';
import { BoundToolSet } from '../router/tool-routing-policy';
import type { ToolRun } from '@/lib/services/tool-execution-context';
import { revisionTools } from '@/lib/canvas/assistant/revision-access';

type Scope = { siteId: string; userId: string; instanceId: string };

/** Register native operations, never credentials. The editor selection, RLS,
 * version checks and write journal belong to the resource implementation. */
export function createCanvasTools(scope: Scope, run?: ToolRun): BoundToolSet[] {
  // No live request or private content in a durable run. This explicitly delegated
  // check returns only a persistible status and reauthorizes at dispatch.
  if (!run || !assistantFeature('revision', process.env)) return [];
  return [new BoundToolSet('canvasRevision', scope, revisionTools(scope, run))];
}
