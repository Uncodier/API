import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';
import type { ToolRequest } from '@/app/api/agents/tools/router/tool-routing-policy';
import { ownerConnectorTranscript } from '@/lib/services/robot-instance/owner-connector-transcript';
import type { AssistantExecutionBoundary } from '@/lib/services/robot-instance/assistant-execution-boundary';
import type { AssistantExecutionOptions } from '@/lib/services/robot-instance/assistant-execution-options';
import { RequestDataView } from '@/lib/services/robot-instance/request-data-view';

type Call=Parameters<AssistantExecutionBoundary['executeTool']>[0];
export type RequestExecutor = {
  signal?: AbortSignal;
  access: ToolRequest;
  pinned?: boolean;
  execute(messages:any[],options:AssistantExecutionOptions,plan:()=>string|undefined,offerFollowup?:boolean):Promise<any>;
};

/** One router, with host-owned retention and destination checks before dispatch. */
export class RequestCatalog {
  private readonly view = new RequestDataView();
  private readonly delegated = Symbol();
  private used=false;
  private restricted=false;
  private connector=false;
  private ephemeral=false;
  private firstBatch = true;
  private soleCall = false;
  private followup = false;
  constructor(readonly tools:RoutedTool[],private plan:()=>string|undefined,private protect:()=>void,private pinned=false) {}
  hasResource(){return this.used || this.pinned;}
  retainLocally(){ this.ephemeral = true; }
  liveOnly(){ return this.ephemeral || this.hasResource() || this.connector; }
  needsVerification() { return this.pinned || this.restricted; }
  prepare(messages:any[]){return this.view.prepare(messages);}
  canUseMedia(){return this.view.canUse(this.delegated);}
  settled(){return this.followup || this.connector || !!this.plan();}
  requestedFollowup(){return this.followup;}
  // This control selects a server-held continuation, never a source, identity
  // or destination supplied by the model. Do not carry another batch into it.
  privateFollowupTool(): RoutedTool {
    return {
      name:'continue_private_answer',
      description:'Only when this message depends on your previous private report (including refreshing its sources), call this alone as the first operation. For independent work use normal tools instead. No IDs or data.',
      parameters:{type:'object',properties:{},additionalProperties:false},
      execute: (args:unknown) => {
        if (!this.soleCall || this.liveOnly() || this.settled() || !args || typeof args !== 'object' ||
            Array.isArray(args) || Object.keys(args).length) {
          return {success:false,executed:false,effectStarted:false,code:'PRIVATE_FOLLOWUP_REQUIRES_FRESH_TURN'};
        }
        this.followup=true;
        this.retainLocally();
        return {success:true};
      },
    };
  }
  observeBatch(message:{tool_calls?:unknown[]}) {
    this.soleCall=this.firstBatch && Array.isArray(message.tool_calls) && message.tool_calls.length === 1;
    this.firstBatch=false;
  }
  finishBatch(){this.firstBatch=false;this.soleCall=false;}
  restrictedDiscovery(){return this.view.hasRestrictedResult();}
  local(args:any){return this.tools.find(tool=>tool.name==='tools')?.requestLocal?.(args);}
  delegatedCall({name,args}:Call){
    if(this.settled() || name!=='tools' || this.local(args)!=='target')return false;
    this.retainLocally();
    if(args.action==='call'){
      // Arguments themselves are ephemeral, even for pre-dispatch rejections.
      this.used=true;this.protect();
    }
    return true;
  }
  restrictResult() {
    this.restricted = true;
    this.view.restrict(this.delegated);
  }
  async dispatch({name,args}:Call,execute:()=>Promise<any>) {
    if(this.settled())return {success:false,executed:false,code:'TURN_SETTLED'};
    if(name==='tools' && this.local(args)==='discovery')return execute();
    const discovery=name==='tools' && ['list','search'].includes(args?.action) &&
      args.tool_origin===undefined && args.connector_id===undefined;
    // A pre-dispatch denial retains the arguments locally but exposes no data.
    // Only host-declared operations may enter this path. In particular, never
    // switch a resource transcript to a connector or a plan continuation.
    const operation = this.tools.find(tool => tool.name === name)?.requestOperation;
    const kind = typeof operation === 'function' ? operation(args) : undefined;
    const independent = kind === 'independent-read' || (kind === 'independent-write' && !this.restricted);
    if(this.used && ((!independent && !discovery) || !this.view.admit())){
      return {success:false,executed:false,effectStarted:false,code:'PRIVATE_DOCUMENT',error:'Restricted arguments were not dispatched.'};
    }
    const result=await execute();
    if(result?.result_visibility && ownerConnectorTranscript([{role:'tool',content:JSON.stringify(result)}]))this.connector=true;
    return result;
  }
}
