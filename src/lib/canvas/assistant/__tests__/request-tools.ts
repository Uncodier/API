import { routeTools, type RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';
import type { createNativeCanvasTools } from '@/lib/canvas/assistant/native';

/** Rebuild from the admitted capabilities on each Assistant step, including
 * after staging speech. Retained handlers must still pass fresh authorization. */
export function requestTools(catalog: Awaited<ReturnType<typeof createNativeCanvasTools>>, siteId:string, userId:string) {
  const inspect = () => catalog.inspect();
  return async (): Promise<RoutedTool[]> => {
    const definitions = await inspect();
    return routeTools(definitions, {siteId,userId,screenHost:{screen:'canvases',
      authorize:async () => new Set((await inspect()).map(t => t.name)),
    }});
  };
}