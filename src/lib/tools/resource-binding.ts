import type { RequestOperation, RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';
import type { ExecutionRoutingReference } from '../services/ai/customer-routing';
import type { ResourceReceipt, ResourceVision, ResourceContext } from './resource-context';
import { resources } from './resource-registry';

export interface ResourceSession {
  inspect(): Promise<RoutedTool[]>;
  receipt(): Promise<ResourceReceipt | undefined>;
  validateCompletion?(): void;
  vision?: ResourceVision;
}
export type ResourceScope = {siteId:string; instanceId:string; actorId:string; actionId:string; ownerProof:string;
  reasoningEffort?: import('../services/ai/ask-brain').AskLevel;
  message:string; signal:AbortSignal; live:{routing:ExecutionRoutingReference; assertActive():Promise<void>}};
export interface ResourceRegistration {
  binding: string;
  parse(raw:unknown): unknown;
  operation(name:string): Exclude<RequestOperation,'independent-read'|'independent-write'>;
  open(request:Request,scope:ResourceScope,target:unknown):Promise<ResourceSession>;
  notice?(receipt:ResourceReceipt):string;
  /** Safe facts from the adapter's verified journal, never from model prose. */
  evidence?(receipt:ResourceReceipt,args:unknown):{action:string;ids:string[];confirmed:boolean;preview:boolean;changed:boolean;revision:number};
}

// One private destination per model view. Do not load its implementation on unrelated turns.
export function bindResource(request:Request, scope:ResourceScope, context?:ResourceContext, registry=resources) {
  const adapter=registry.find(item=>item.binding===(context?.type ?? registry[0]?.binding));
  if(context && !adapter)throw Error('Unknown resource');
  let opening:Promise<ResourceSession>|undefined;
  let session:ResourceSession|undefined;
  const vision:ResourceVision=async(route,model,rows)=>session?.vision?.(route,model,rows);
  return {
    adapter,
    async inspect() {
      if(!adapter)return [];
      opening ??= adapter.open(request,scope,context?.target);
      session=await opening;
      return session.inspect();
    },
    receipt:async()=>session?.receipt(),
    validateCompletion:()=>session?.validateCompletion?.(),
    vision,
  };
}
