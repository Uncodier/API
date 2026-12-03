import { sumCreditBalances } from './credit-balance-sum';

/** Product credits are USD-denominated. Tools and sandbox have separate tariffs. */
export const OPENROUTER_COST_MULTIPLIER = 1.25;

function reportedCost(cost: unknown): number {
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) {
    throw new Error('OpenRouter actual cost unavailable; billing requires reconciliation');
  }
  return cost;
}

/** Platform settlements only, after the customer receipt check. On global BYOK
 * the gateway fee and the separately billed inference are distinct expenses. */
export function platformOpenRouterProviderCost(usage: unknown): number {
  const data = usage as { cost?: unknown; is_byok?: unknown; cost_details?: { upstream_inference_cost?: unknown } } | null;
  const gateway = reportedCost(data?.cost);
  if (data?.is_byok !== undefined && typeof data.is_byok !== 'boolean') {
    throw new Error('Invalid OpenRouter BYOK evidence; billing requires reconciliation');
  }
  const cost = data?.is_byok === true ? sumCreditBalances(gateway, reportedCost(data.cost_details?.upstream_inference_cost)) : gateway;
  if (!Number.isFinite(cost * OPENROUTER_COST_MULTIPLIER)) throw new Error('OpenRouter actual cost is outside the supported range');
  return cost;
}

export function calculateOpenRouterCreditCharge(usage: unknown): number {
  return platformOpenRouterProviderCost(usage) * OPENROUTER_COST_MULTIPLIER;
}
