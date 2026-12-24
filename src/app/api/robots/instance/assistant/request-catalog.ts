import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';
import type { ToolRequest } from '@/app/api/agents/tools/router/tool-routing-policy';
import { ownerConnectorTranscript } from '@/lib/services/robot-instance/owner-connector-transcript';
import type { AssistantExecutionBoundary } from '@/lib/services/robot-instance/assistant-execution-boundary';
import type { AssistantExecutionOptions } from '@/lib/services/robot-instance/assistant-execution-options';
import { RequestDataView } from '@/lib/services/robot-instance/request-data-view';

type Call=Parameters<AssistantExecutionBoundary['executeTool']>[0];
export type RequestExecutor = {
  access: ToolRequest;
  execute(messages:any[],options:AssistantExecutionOptions,plan:()=>string|undefined):Promise<any>;
};

/** One router, with host-owned retention and destination checks before dispatch. */
export class RequestCatalog {
  private readonly view = new RequestDataView();
  private readonly delegated = Symbol();
  private used=false;
  private restricted=false;
  private connector=false;
  private ephemeral=false;
  constructor(readonly tools:RoutedTool[],private plan:()=>string|undefined,private protect:()=>void,private pinned=false) {}
  privateDocument(){return this.used || this.pinned;}
  retainLocally(){ this.ephemeral = true; }
  liveOnly(){ return this.ephemeral || this.privateDocument() || this.connector; }
  needsVerification() { return this.pinned || this.restricted; }
  prepare(messages:any[]){return this.view.prepare(messages);}
  canUseMedia(){return this.view.canUse(this.delegated);}
  settled(){return this.connector || !!this.plan();}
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
    // A clean provider batch may contain independent native reads. Do not allow
    // an arbitrary sibling (provider, logging wrapper, send, plan handoff) to
    // inherit restricted data, even if it claims to be a read.
    const operation = this.tools.find(tool => tool.name === name)?.requestOperation;
    const nativeRead = typeof operation === 'function' && operation(args) === 'independent-read';
    if(this.used && ((!nativeRead && !discovery) || !this.view.admit())){
      return {success:false,executed:false,effectStarted:false,code:'PRIVATE_DOCUMENT',error:'Restricted arguments were not dispatched.'};
    }
    const result=await execute();
    if(result?.result_visibility && ownerConnectorTranscript([{role:'tool',content:JSON.stringify(result)}]))this.connector=true;
    return result;
  }
}
