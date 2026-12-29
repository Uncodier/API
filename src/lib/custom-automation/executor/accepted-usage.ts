import type OpenAI from 'openai';
import { getExecutionRouting } from '@/lib/services/ai/customer-routing';
import { platformOpenRouterProviderCost } from '@/lib/services/billing/agent-pricing';

type CostFields = {cost?:unknown;is_byok?:unknown;cost_details?:{upstream_inference_cost?:unknown}};
type Generation = {id?:unknown;model?:unknown;total_cost?:unknown;is_byok?:unknown;upstream_inference_cost?:unknown};

// Only for an accepted live platform completion, using its own client, never
// for a failed dispatch. Resolve evidence BEFORE the existing single settlement.
export async function acceptedUsage(client:Pick<OpenAI,'get'>,siteId:string,completion:{
  usage?:unknown;id?:unknown;model?:unknown;
},signal?:AbortSignal) {
  const {usage,id,model}=completion;
  if(typeof id!=='string' || !/^gen-[a-zA-Z0-9_-]{1,160}$/.test(id) ||
    typeof model!=='string' || !model || signal?.aborted)return usage;
  try { platformOpenRouterProviderCost(usage);return usage; } catch { /* missing evidence */ }
  const original=usage as CostFields|null|undefined;
  try {
    if(getExecutionRouting(siteId)?.payer!=='platform')return usage;
    const {data}=await client.get<{id:string},{data:Generation}>('/generation',{
      query:{id},timeout:2500,maxRetries:0,signal,
    });
    if(!data || data.id!==id || data.model!==model || typeof data.is_byok!=='boolean')return usage;
    // Partial evidence must agree. Do not reinterpret malformed numbers or
    // count the upstream vendor a second time on gateway-funded requests.
    const upstream=original?.cost_details?.upstream_inference_cost;
    if((original?.is_byok!=null && original.is_byok!==data.is_byok) ||
      (original?.cost!=null && original.cost!==data.total_cost) ||
      (data.is_byok && upstream!=null && upstream!==data.upstream_inference_cost))return usage;
    const recovered={cost:data.total_cost,is_byok:data.is_byok,
      ...(data.is_byok && {cost_details:{upstream_inference_cost:data.upstream_inference_cost}})};
    platformOpenRouterProviderCost(recovered);
    return recovered;
  } catch {
    // Preserve pending-ledger handling. Never retry inference or guess a cost.
    return usage;
  }
}