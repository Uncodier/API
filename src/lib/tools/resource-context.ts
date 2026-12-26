import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ExecutionRoutingReference } from '../services/ai/customer-routing';
import { resources } from './resource-registry';

// Reject retired pins rather than silently widening a conversation.
export const resourceFields = {resource_context:z.unknown().optional(),canvas_hint:z.never().optional()};
export type ResourceContext = {type:string;target:unknown};
export function parseResourceContext(raw:unknown,registry=resources):ResourceContext|undefined {
  if(raw===undefined)return;
  if(Buffer.byteLength(JSON.stringify(raw))>4096)throw Error('Oversized selector');
  const {type}=z.object({type:z.string().min(1).max(64)}).parse(raw);
  const adapter=registry.find(item=>item.binding===type);
  if(!adapter)throw Error('Unsupported selector');
  const target=adapter.parse(raw);
  if(target==null)throw Error('Missing target');
  return {type,target};
}
export type ResourceReceipt = Readonly<Record<string,unknown>>;
export type ResourceVision = (route:ExecutionRoutingReference,model:string,rows:any[])=>Promise<any[] | undefined>;
export function resourceOwnership(proof:string) {
  return {assistant_owner_hash:createHash('sha256').update(proof).digest('hex')};
}
