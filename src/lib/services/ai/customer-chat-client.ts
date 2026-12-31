import type OpenAI from 'openai';
import { askPreset, isAskLevel } from './ask-brain';
import { CustomerRoutingError, getExecutionRouting, getCustomerCapability, resolveCustomerDispatch,
  type CustomerCapability, type ExecutionRoutingReference } from './customer-routing';
import { beginCustomerInference, rejectCustomerInference, recordCustomerInference, CustomerReceiptError } from '../billing/customer-inference-receipts';
import type { ChatCapability } from '@/lib/integrations/openrouter/chat-contract';
import { getProviderRetryDecision } from './provider-retry-policy';
import { resolveChatOutputTokens } from './openrouter-chat-request';
import { hasCanvasInput } from '../robot-instance/preview-evidence';

function capabilityFor(request: any): CustomerCapability {
  if (getCustomerCapability() === 'summary') return 'summary';
  // Host-marked previews stay on Assistant's selected model. Vision remains a
  // required capability; never switch to a different model for Canvas.
  if (hasCanvasInput(request.messages)) return 'tools';
  if (Array.isArray(request.messages) && request.messages.some((m: any) =>
    Array.isArray(m.content) && m.content.some((p: any) => p.type === 'image_url'))) return 'vision';
  if (request.tools?.length) return 'tools';
  if (request.response_format) return 'structured';
  return 'text';
}

function requiredCapabilities(request: any, capability: CustomerCapability) {
  if (hasCanvasInput(request.messages)) return ['text','vision','tools',...(request.response_format?['structured']:[])] as ChatCapability[];
  return [capability, request.tools?.length ? 'tools' : null,
    request.response_format ? 'structured' : null,
    request.messages?.some((m: any) => Array.isArray(m.content) &&
      m.content.some((p: any) => p.type === 'image_url')) ? 'vision' : null].filter(Boolean) as ChatCapability[];
}

// Host-only tag survives the retry adapter's shallow copies, but is never
// serialized. Do not opt unrelated BYOK clients into the executor's defaults.
export const askEffort = Symbol('askEffort');

// Only pass the normalized effort, never arbitrary reasoning options. The
// effective (possibly substituted vision/structured) model owns capability.
function customerPayload(request: any, model: string, siteId: string, outputTokens: number, supportsReasoning = false, brain = false) {
  const level = request[askEffort];
  const effort = supportsReasoning && isAskLevel(level) ? askPreset(level).effort : undefined;
  // An old queue entry or preference can outlive opt-in. Never send an extended
  // effort to a fixed pin whose catalog only advertised generic reasoning.
  const reasoning = effort ? { effort: !brain && (effort === 'xhigh' || effort === 'max') ? 'high' : effort } : undefined;
  const {[askEffort]:_hostOnly,...body} = request;
  return { ...body, model, user: siteId, max_tokens: outputTokens, max_completion_tokens: undefined,
    provider: { allow_fallbacks: false, require_parameters: true }, route: undefined, models: undefined,
    temperature: undefined, top_p: undefined, reasoning, verbosity: undefined,
    ...(request.stream ? { stream_options: { include_usage: true } } : {}) };
}

/** Host-only preview for plan request construction. No receipt, dispatch, credential in
 * the result, or replacement for the authorization/budget check at actual admission. */
export async function customerPlanInputLimit(request: any, siteId?: string) {
  const routing = getExecutionRouting(siteId);
  if (routing?.payer !== 'customer') return;
  const capability = capabilityFor(request);
  const { modelId, contextLength, maxCompletionTokens, supportsReasoning, brain } = await resolveCustomerDispatch(routing, capability,
    requiredCapabilities(request, capability), request[askEffort]);
  if (!Number.isSafeInteger(contextLength) || !contextLength || contextLength <= 0) {
    throw new CustomerRoutingError('CUSTOMER_CONTEXT_BUDGET_EXCEEDED');
  }
  const outputTokens = Math.min(resolveChatOutputTokens(request.max_tokens), maxCompletionTokens ?? Infinity);
  if (!Number.isSafeInteger(outputTokens) || outputTokens < 1) throw new CustomerRoutingError('CUSTOMER_CONTEXT_BUDGET_EXCEEDED');
  // Respect both the conservative adapter guard and the larger of the two wire
  // envelopes. Measuring the fixed portion once avoids serializing tool schemas per row.
  const empty = { ...request, max_tokens: outputTokens, messages: [] };
  const overhead = Math.max(Buffer.byteLength(JSON.stringify(empty)), Buffer.byteLength(JSON.stringify(
    customerPayload(empty, modelId, routing.siteId, outputTokens, supportsReasoning, brain)))) - 2;
  return { modelId, outputTokens, budget: contextLength - outputTokens,
    measure: (messages: unknown[]) => overhead + Buffer.byteLength(JSON.stringify(messages)) };
}

/** Only the implemented protocol is exposed; unsupported SDK methods cannot access global credentials. */
export function customerChatClient(routing: ExecutionRoutingReference,
  factory: (apiKey: string) => OpenAI): OpenAI {
  const blocked = () => { throw new CustomerRoutingError('CUSTOMER_ADAPTER_UNSUPPORTED'); };
  const create = async (request: any, options?: any) => {
    if (getExecutionRouting() !== routing) throw new CustomerRoutingError('CUSTOMER_CLIENT_SCOPE_MISMATCH');
    if (!request || typeof request !== 'object') throw new CustomerRoutingError('INVALID_CUSTOMER_REQUEST');
    const capability = capabilityFor(request);
    const required = requiredCapabilities(request, capability);
    // Validate one current credential/catalog snapshot. Independent single-purpose
    // pins may differ; the primary selected model must satisfy the full request.
    const selected = await resolveCustomerDispatch(routing, capability, required, request[askEffort]);
    if(hasCanvasInput(request.messages) && selected.modelId!==request.model)throw new CustomerRoutingError('CUSTOMER_ROUTE_MISMATCH');
    if (request.modalities?.some((m: string) => m !== 'text') || request.audio || request.plugins) blocked();
    if (request.messages?.some((message: any) => Array.isArray(message.content) &&
        message.content.some((part: any) => !['text', 'image_url'].includes(part?.type)))) blocked();
    const outputTokens = request.max_tokens ?? 8192;
    // Conservative byte bound includes tool schemas/images; never budget the substituted global model.
    const inputBytes = Buffer.byteLength(JSON.stringify(request), 'utf8');
    if (!selected.contextLength || !Number.isSafeInteger(outputTokens) || outputTokens < 1 ||
        (selected.maxCompletionTokens != null && outputTokens > selected.maxCompletionTokens) ||
        inputBytes + outputTokens > selected.contextLength) {
      throw new CustomerRoutingError('CUSTOMER_CONTEXT_BUDGET_EXCEEDED');
    }
    const client = factory(selected.apiKey);
    // Customer policy owns model and provider fallback, not model/client arguments.
    const payload = customerPayload(request, selected.modelId, routing.siteId, outputTokens, selected.supportsReasoning, selected.brain);
    let response: any;
    const eventId = await beginCustomerInference({ routing, capability, requestedModel: selected.modelId });
    try {
      response = await client.chat.completions.create(payload, {
        signal: options?.signal, timeout: options?.timeout, maxRetries: 0,
      });
    } catch (error: any) {
      const generationId = error?.generationId || error?.error?.generation_id || error?.error?.metadata?.generation_id;
      const usage = error?.usage || error?.error?.usage;
      const predispatch = !generationId && !usage && ([400, 401, 402, 403, 404, 405, 409, 422, 429].includes(error?.status) ||
        ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'].includes(error?.cause?.code));
      if (!predispatch) await recordCustomerInference({ routing, capability, eventId,
        generationId, usage, requestedModel: selected.modelId, uncertain: true });
      // Never retain provider headers/body/cause (may contain credentials).
      if (!predispatch) throw new CustomerReceiptError();
      await rejectCustomerInference(eventId, routing);
      const retry = getProviderRetryDecision(error);
      if (retry) throw new CustomerRoutingError('CUSTOMER_PROVIDER_TRANSIENT_REJECTED', retry.retryAt);
      throw new CustomerRoutingError(error?.status === 402 ? 'CUSTOMER_FUNDING_REQUIRED' : 'CUSTOMER_PROVIDER_REJECTED');
    }
    if (!request.stream) {
      await recordCustomerInference({ routing, capability, eventId, generationId: response?.id,
        usage: response?.usage, model: response?.model, requestedModel: selected.modelId,
        provider: response?.provider });
      return response;
    }
    return (async function* () {
      let usage: unknown, generationId: string | undefined, model: string | undefined, provider: string | undefined;
      let complete = false;
      let terminal = false;
      try {
        for await (const chunk of response) {
          if (chunk?.usage) usage = chunk.usage;
          if (chunk?.id) generationId = chunk.id;
          if (chunk?.model) model = chunk.model;
          if (typeof chunk?.provider === 'string') provider = chunk.provider;
          if (chunk?.error || chunk?.choices?.some((choice: any) => choice.finish_reason === 'error')) {
            throw new CustomerReceiptError();
          }
          terminal ||= chunk?.choices?.some((choice: any) =>
            ['stop', 'tool_calls', 'length', 'content_filter'].includes(choice.finish_reason)) === true;
          yield chunk;
        }
        if (!terminal) throw new CustomerReceiptError();
        complete = true;
      } catch { throw new CustomerReceiptError(); }
      finally {
        await recordCustomerInference({ routing, capability, eventId, generationId, usage, model,
          requestedModel: selected.modelId, provider, uncertain: !complete });
      }
    })();
  };
  return new Proxy({ chat: { completions: { create } } }, {
    get(target, property) {
      if (property === 'chat') return target.chat;
      if (property === 'baseURL') return 'https://openrouter.ai/api/v1';
      if (property === 'maxRetries') return 0;
      return blocked();
    },
  }) as unknown as OpenAI;
}