import { screenToolNames, type RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';
import { ownerConnectorTranscript } from '@/lib/services/robot-instance/owner-connector-transcript';
import type { AssistantExecutionBoundary } from '@/lib/services/robot-instance/assistant-execution-boundary';
import type { AssistantExecutionOptions } from '@/lib/services/robot-instance/assistant-execution-options';

type Call=Parameters<AssistantExecutionBoundary['executeTool']>[0];
export type RequestExecutor=(messages:any[],options:AssistantExecutionOptions,plan:()=>string|undefined)=>Promise<any>;

/** Both catalogs are ordinary routeTools closures. Combine discovery, not
 * authority: private arguments never enter general tools, recovery or search. */
export class RequestCatalog {
  private used=false;
  private connector=false;
  constructor(readonly tools:RoutedTool[],private plan:()=>string|undefined,private protect:()=>void) {}
  privateDocument(){return this.used;}
  settled(){return this.connector || !!this.plan();}
  documentTarget(args:any){
    return screenToolNames.has(args?.name) && args.tool_origin===undefined && args.connector_id===undefined &&
      (args.action==='call'||args.action==='describe');
  }
  documentCall({name,args}:Call){
    if(this.settled() || name!=='tools' || !this.documentTarget(args))return false;
    if(args.action==='call'){this.used=true;this.protect();}
    return true;
  }
  async dispatch({name,args}:Call,execute:()=>Promise<any>,documents:RoutedTool) {
    const discovery=name==='tools' && ['list','search'].includes(args?.action) &&
      args.tool_origin===undefined && args.connector_id===undefined && (!args.screen || args.screen==='canvases');
    if(this.settled())return {success:false,executed:false,code:'TURN_SETTLED'};
    if(this.used){
      if(discovery)return documents.execute(args);
      return {success:false,executed:false,effectStarted:false,code:'PRIVATE_DOCUMENT',error:'Cannot send private Canvas data to another destination.'};
    }
    const result=await execute();
    if(result?.result_visibility && ownerConnectorTranscript([{role:'tool',content:JSON.stringify(result)}]))this.connector=true;
    if(!discovery || this.connector)return result;
    const extra=await documents.execute(args);
    if(!extra?.success || !extra.tools?.length)return result;
    if(!result?.success || !Array.isArray(result.tools))return extra;
    const tools=[...extra.tools,...result.tools];
    return {...result,tools,count:tools.length,categories:[...new Set(tools.map(t=>t.category).filter(Boolean))]};
  }
}
