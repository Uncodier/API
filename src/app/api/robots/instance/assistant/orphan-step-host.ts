import { ZodError } from 'zod';
import { randomUUID } from 'node:crypto';
import { confirmedNative, fingerprint, observedEffect, type OrphanEffect } from './orphan-effect-receipt';
import { priorRecordEffect, recordEffectHistory } from './record-effect-history';
import type { AssistantExecutionBoundary } from '@/lib/services/robot-instance/assistant-execution-boundary';
import type { AssistantContext } from './types';
import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';
import type { OrphanClaim } from '@/app/api/cron/orphan-plans/scope';

// Process-local admission. Never serialize callbacks, claim or lock into a model payload.
type Check = () => Promise<void>;
const hosts = new WeakMap<AssistantContext, ReturnType<typeof orphanToolPolicy>>();
export function attachOrphanStepHost(context: AssistantContext, check: Check, beforeWrite?: Check, history: any[] = [], retry = false) {
  const policy = orphanToolPolicy(check, beforeWrite, history, retry);
  hosts.set(context, policy);
  return policy;
}
export function orphanStepHost(context: AssistantContext) { return hosts.get(context); }

export async function startOrphanTurn(claim: OrphanClaim, step: any, messages: any[], startedAt: string,
  save: (patch: any, phase: string, gateId?: string) => Promise<void>) {
  const prior = step.result?.assistant_execution;
  if (prior) {
    if (step.status !== 'in_progress' || prior.version !== 1 || prior.state !== 'exhausted' ||
        prior.orphan_plan_claim_id !== claim.claim_id || prior.manualResumeOnly || prior.awaitingInput || prior.resultContractVersion !== 2 ||
        !Number.isSafeInteger(prior.turns) || prior.turns < 0 || prior.inFlight || prior.billingUnconfirmed || prior.recoveryBudgetExhausted ||
        ['effectGateId', 'uncertainToolEffect', 'inFlightSince', 'lease_token'].some(key => Object.hasOwn(prior, key))) {
      throw new Error('Invalid orphan continuation checkpoint');
    }
  } else if (step.status !== 'pending' || step.started_at != null || step.completed_at != null ||
      step.result != null || step.actual_output != null || step.error_message != null || (step.retry_count ?? 0) !== 0) {
    throw new Error('Orphan step has no pristine starting point');
  }
  const base = { version: 1, resultContractVersion: 2, orphan_plan_claim_id: claim.claim_id, turns: prior?.turns ?? 0, messages };
  async function mark(state: 'exhausted' | 'running', billingUnconfirmed = false, gateId?: string) {
    await save({ plan_id: claim.plan_id, instance_id: claim.instance_id, site_id: claim.site_id,
      steps: [{ id: step.id, status: 'in_progress', started_at: startedAt, completed_at: null, error_message: null,
        result: { ...step.result, assistant_execution: { ...base, state, ...(gateId && { effectGateId: gateId }),
          ...(billingUnconfirmed && { billingUnconfirmed: true }) } } }] }, `orphan ${state} checkpoint`, gateId);
  }
  // A fresh CAS fences concurrent attempts even if we loaded an exhausted checkpoint.
  await mark('exhausted');
  let gateAttempted = false;
  let gateUnconfirmed = false;
  return {
    gateAttempted: () => gateAttempted,
    gateUnconfirmed: () => gateUnconfirmed,
    beforeWrite: async () => {
      gateAttempted = true; // Acknowledgement can be lost; never undo this transition on error.
      // Unique even for two identical operations in the same model response. Only
      // this still-waiting native invocation knows it hasn't dispatched yet.
      gateUnconfirmed = true;
      await mark('running', false, randomUUID());
      gateUnconfirmed = false;
    },
    markBillingUnconfirmed: async () => {
      // Billing uncertainty must not replace the evidence for a potential paid search or Records write.
      if (!gateAttempted) await mark('running', true);
    },
  };
}

const reads = new Set(['plan_result', 'skill_lookup', 'instance_history']);
const actions: Record<string, string[]> = { record: ['list', 'create', 'update'], record_category: ['list'] };

/** Narrow native tools before the generic discovery router captures its catalog.
 * Preserve the canonical screen/actor guards and reject ambiguous writes or charges
 * even if the generic router turns an exception into a model-visible error.
 */
export function orphanToolPolicy(check: Check, beforeWrite?: Check, history: any[] = [], retry = false) {
  let effectUnconfirmed = false;
  let callId: string | undefined;
  type Pending = { name: OrphanEffect; action?: string; operation?: string; recordId?: string; reused?: any };
  let pending: Pending | undefined;
  const reusePrior = Symbol('return a confirmed prior observation');
  const ambiguousPrior = Symbol('saved Records outcome is ambiguous');
  const receipts = new Map<string, { name: OrphanEffect; operation: string; outcome: string }>();
  const records = recordEffectHistory(history);
  function assertConfirmed() { if (effectUnconfirmed) throw new Error('Orphan tool effect requires reconciliation'); }

  // Injected only into the native builders, after their ordinary permission
  // guards and validators. No model-supplied callback or success flag is trusted.
  async function beforeEffect(name: OrphanEffect, input?: unknown) {
    if (!pending || pending.name !== name || !callId || pending.operation || !beforeWrite) throw new Error('Missing unique orphan effect gate');
    await check();
    const operation = fingerprint([name, pending.action, input]);
    pending.operation = operation;
    if (name === 'record') {
      pending.recordId = (input as {record_id?:string} | undefined)?.record_id;
      try {
        pending.reused = priorRecordEffect(records, pending.action === 'update' ? 'update' : 'create', operation, pending.recordId);
      } catch {
        // The current call hasn't run. Let inference use another authorized
        // action or report the blocker; don't launch a failed inference retry.
        throw ambiguousPrior;
      }
      if (pending.reused) throw reusePrior;
    } else if (retry) {
      const matches = history.map(m => observedEffect(m, name)).filter(r => r?.operation === operation);
      if (matches.length) {
        if (!matches.every(r => r?.outcome === matches[0]!.outcome)) throw new Error('Conflicting confirmed orphan outcomes');
        pending.reused = matches[0]!.result;
        throw reusePrior; // Return the observation without crossing the native effect boundary.
      }
    }
    effectUnconfirmed = true;
    await beforeWrite();
  }
  function decorate(tools: RoutedTool[]): RoutedTool[] {
    return tools.filter(t => reads.has(t.name) || t.name === 'webSearch' || Object.hasOwn(actions, t.name)).map(tool => {
      const allowed = actions[tool.name];
      return { ...tool, ...(tool.name === 'record' && { description: 'List records or create or update one record at a time. Bulk actions are unavailable in unattended plans.' }),
        ...(allowed && { parameters: { ...tool.parameters, properties: { ...tool.parameters.properties,
        action: { type: 'string', enum: allowed } } } }), execute: async (args: any) => {
        await check();
        assertConfirmed();
        if (allowed && !allowed.includes(args?.action)) throw new Error('Action unavailable to unattended plan');
        const effect = tool.name === 'webSearch' || (tool.name === 'record' && args.action !== 'list');
        if (!effect) return tool.execute(args);
        if (!callId || pending || receipts.has(callId) || history.some(m => m?.tool_call_id === callId)) throw new Error('Missing unique orphan effect call');
        const current: Pending = { name: tool.name as OrphanEffect, action: allowed ? args.action : undefined };
        pending = current;
        try {
          let reply;
          try { reply = await tool.execute(args); }
          catch (error) {
            if (error === ambiguousPrior) return { success:false, executed:false, effectStarted:false, code:'RECORD_RECONCILIATION_REQUIRED',
              error:'Prior Records evidence is ambiguous. No write was dispatched. Reconcile before writing.' };
            if (current.name === 'webSearch' && !current.operation && error instanceof ZodError) {
              return { success:false, executed:false, effectStarted:false, code:'INVALID_TOOL_ARGUMENTS',
                recovery:{action:'fix_arguments'}, error:'Supply a nonblank query of at most 8000 characters.' };
            }
            if (error !== reusePrior || !current.reused) throw error;
            reply = current.reused;
          }
          if (!current.operation || !confirmedNative(current.name, reply)) {
            if (reply?.success === true) throw new Error('Missing orphan effect confirmation');
            return reply;
          }
          if (current.recordId && current.recordId.toLowerCase() !== reply.data.id.toLowerCase()) throw new Error('Unconfirmed target record');
          const receipt = { name: current.name, operation: current.operation, outcome: fingerprint(reply) };
          receipts.set(callId, receipt);
          if (current.name === 'record') records.entries.push({operation:receipt.operation, result:reply, reused:!!current.reused});
          effectUnconfirmed = false;
          return { ...reply, orphan_effect_receipt: { tool: receipt.name, operation: receipt.operation, outcome: receipt.outcome,
            ...(current.reused && { reused: true, message: 'Prior confirmed outcome; no new operation performed.' }) } };
        } finally { pending = undefined; }
      } };
    });
  }
  // The canonical executor can retry a provider admission internally. Recheck
  // each actual dispatch as well as each tool; retain canonical site billing.
  const boundary: AssistantExecutionBoundary = {
    beforeModel: check, onModelMessage: check,
    async executeTool(call, execute) {
      await check(); assertConfirmed();
      if (callId) throw new Error('Concurrent orphan tool calls are unavailable');
      callId = call.id;
      try { return await execute(); } finally { callId = undefined; }
    },
    async afterTurn() { assertConfirmed(); await check(); },
  };
  function assertHistory(messages: any[], prior: any[]) {
    assertConfirmed();
    if (!Array.isArray(messages) || !messages.length) throw new Error('Missing orphan continuation history');
    // Checkpointed tool observations (including legacy unstamped replies) must
    // not silently disappear on a subsequent read-only or result-report turn.
    const oldTools = prior.filter(m => m?.role === 'tool');
    const tools = messages.filter(m => m?.role === 'tool');
    if (oldTools.some((m, i) => m.name !== tools[i]?.name || m.tool_call_id !== tools[i]?.tool_call_id ||
        JSON.stringify(m.content) !== JSON.stringify(tools[i]?.content))) throw new Error('Lost orphan tool history');
    // A successful native reply is not a saved observation. The router or transcript
    // serializer can still fail after the effect. Require its exact receipt in the new history.
    for (const [id, receipt] of receipts) {
      const matches = messages.filter(m => m?.role === 'tool' && m.tool_call_id === id);
      const seen = matches.length === 1 && observedEffect(matches[0], receipt.name);
      if (!seen || seen.operation !== receipt.operation || seen.outcome !== receipt.outcome || prior.some(m => m?.tool_call_id === id)) {
        throw new Error('Orphan effect receipt unconfirmed');
      }
    }
  }
  return { decorate: Object.assign(decorate, { beforeEffect }), assertConfirmed, assertHistory, boundary };
}
