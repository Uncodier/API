import { supabaseAdmin } from '@/lib/database/supabase-client';
import { platformOpenRouterProviderCost } from './agent-pricing';
import { openRouterCostEvidence } from './openrouter-cost-evidence';
import { requirementChargeMetadata } from './requirement-charge-context';
import { hasCustomerInferenceReceipt } from './customer-inference-receipts';

export interface OpenRouterUsageCharge {
  siteId: string;
  usage: unknown;
  generationId?: string;
  /** Stable host-generated identity, created before dispatch; not supplied by the model. */
  eventId: string;
  metadata?: Record<string, unknown>;
}

export class OpenRouterBillingError extends Error {
  constructor() {
    super('OpenRouter credit deduction unconfirmed; billing requires reconciliation');
    this.name = 'OpenRouterBillingError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Only a confirmed predispatch requirement reservation shortage, never settlement uncertainty. */
export class RequirementCreditsExhaustedError extends OpenRouterBillingError {
  constructor(readonly requiredCredits: number) {
    super();
    if (!Number.isFinite(requiredCredits) || requiredCredits <= 0) throw new OpenRouterBillingError();
    // Retain the terminal billing name used by executor catches; classify by instance,
    // not a serializable name/message or an unproven creditExhausted result.
    this.message = 'Requirement account credits exhausted before dispatch';
  }
}

/** One ledger event per accepted generation, even after a lost RPC response. */
export async function chargeOpenRouterUsage(input: OpenRouterUsageCharge): Promise<void> {
  if (!input.siteId || !input.eventId) throw new Error('Missing OpenRouter billing ownership');
  if (hasCustomerInferenceReceipt(input.siteId, input.usage, input.generationId)) return;
  let cost: number | null = null;
  try { cost = platformOpenRouterProviderCost(input.usage); }
  catch { /* Persist accepted, unpriced work instead of estimating from token counts. */ }
  const charge = {
    p_site_id: input.siteId,
    p_event_id: input.generationId || input.eventId,
    p_provider_cost: cost,
    // Deliberately do not persist arbitrary provider/model content or raw usage here.
    p_metadata: { ...Object.fromEntries(Object.entries(input.metadata || {}).filter(([key, value]) =>
      ['command_id', 'agent_id', 'instance_id', 'session_id', 'plan_id', 'run_plan_id', 'step_id',
        'message_id', 'attempt', 'retry_count', 'model', 'context'].includes(key) &&
      ((typeof value === 'string' && value.length <= 256) ||
        (typeof value === 'number' && Number.isFinite(value)))),
    ), ...openRouterCostEvidence(input.usage), ...requirementChargeMetadata(input.siteId) },
  };
  for (let attempt = 0; ; attempt++) {
    // Retry only settlement, with the exact same ledger key and cost. A timeout
    // reported by PostgreSQL is not the same as losing the HTTP response.
    let result;
    try { result = await supabaseAdmin.rpc('bill_openrouter_generation', charge); }
    catch { throw new OpenRouterBillingError(); }
    const err = result?.error;
    if (!err && result?.data?.success === true && cost !== null) return;
    const aborted = err?.code === '40P01' || err?.code === '40001' ||
      (err?.code === '57014' && err.message === 'canceling statement due to statement timeout');
    if (attempt !== 0 || !aborted || cost === null) throw new OpenRouterBillingError();
    await new Promise(resolve => setTimeout(resolve, 100 + Math.floor(Math.random() * 200)));
  }
}