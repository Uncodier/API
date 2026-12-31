import { getRun, resumeHook } from 'workflow/api';
import { resolveToolRequestPrincipal, canToolPrincipalAccessSite } from '@/lib/security/tool-request-principal';
import { assistantInstanceAccess } from '@/lib/security/assistant-instance-access';
import { assistantResponseStream } from '../response-stream';
import { verifyDevice } from '../desktop/protocol';
import { accept } from '../desktop/store';

export const maxDuration = 800;
export async function POST(request:Request) {
  const rejected = (status:number) => Response.json({success:false,error:'Desktop receipt unavailable.'},{status});
  try {
    const principal = await resolveToolRequestPrincipal(request);
    if (!principal?.userSession || principal.internal || !principal.userId) return rejected(401);
    const body = await request.json();
    const result = verifyDevice(body?.proof);
    if (result.type !== 'result') return rejected(400);
    const {scope,address,next} = result;
    const {userId,siteId,instanceId} = scope;
    if (userId !== principal.userId || body.site_id !== siteId || body.instance_id !== instanceId ||
        !await canToolPrincipalAccessSite(principal,siteId) || await assistantInstanceAccess(request,principal,
          {id:instanceId,site_id:siteId,user_id:userId}) !== 200) return rejected(403);
    const token = await accept(result);
    // A lost signal is reconciled by the same registered wait at its deadline.
    // Repeated signals have one consumer and carry no client-provided model data.
    try { await resumeHook(token,address.operation); } catch { /* durable receipt already accepted */ }
    return assistantResponseStream(getRun(address.runId),instanceId,address.action,{
      actor:{userId,siteId,requestId:scope.requestId},signal:request.signal,
      desktop:{scope,challenge:next,revision:address.revision+1},
    });
  } catch { return rejected(409); }
}