import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';
import type { ToolRun } from '@/lib/services/tool-execution-context';

/** Server-only. The destination is the ordinary execution's status receipt,
 * never a user-selected channel, provider, address or document export. */
type Input = { siteId: string; userId: string; instanceId: string };
type Verify=(params:Record<string,unknown>)=>Promise<boolean>;

async function verify(params:Record<string,unknown>) {
  const {supabaseAdmin}=await import('@/lib/database/supabase-client');
  const response=await supabaseAdmin.rpc('verify_delegated_canvas_revision',params).abortSignal(AbortSignal.timeout(4000));
  return !response.error && response.data===true;
}

export function revisionTools(scope: Input, run: ToolRun, check: Verify = verify) {
  const {siteId,instanceId,userId}=scope;
  const {host,workId,stepId,owner,generation,assertActive}=run;
  const args={p_site:siteId,p_instance:instanceId,p_actor:userId,p_host:host,p_work:workId,
    p_step:stepId,p_owner:owner,p_generation:generation};
  async function allowed() {
    await assertActive();
    let confirmed=false;
    try { confirmed=await check({...args})===true; } catch { return false; }
    if(confirmed) await assertActive();
    return confirmed;
  }
  // Only a constant, persistible receipt. Never return RPC output verbatim.
  const tool:RoutedTool={name:'verify_canvas_revision',effect:'read',
    description:'Verify that the one explicitly delegated Canvas revision is still current. Use {}. Does not read contents, edit, export or send.',
    parameters:{type:'object',properties:{},additionalProperties:false},
    async execute(input) {
      if(!input || typeof input!=='object' || Array.isArray(input) || Object.keys(input).length || !await allowed()) {
        return {success:false,executed:false,effectStarted:false,code:'TOOL_SCREEN_ACCESS_DENIED'};
      }
      return {ok:true,output:{revision_verified:true,content_read:false}};
    },
  };
  return async () => await allowed() ? [tool] : [];
}