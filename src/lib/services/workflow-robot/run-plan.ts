import { isConnectorWorkflow } from '@/app/api/cron/workflows/connector-admission';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { withAssistantRouting } from '@/app/api/robots/instance/assistant/execution-routing';
import { getPlanRouting } from './plan-routing';
import { claimWorkflowRunExecution, renewWorkflowRunExecutionClaim, finishWorkflowRunExecution } from './execution-claim';
import { beginWorkflowTurn, clearWorkflowTurn, patchWorkflowPlan, readActiveWorkflowTurn, settleWorkflowTurn,
  type WorkflowPlanPatch, type WorkflowTurnCheckpoint } from './turn-checkpoint';
import { assertProcurementWorkflowActorAccess, isProcurementWorkflowTable } from './procurement-access';
import { shouldRunWorkflowStep } from './relation-routing';
import { canRetryStep, resolveMaxRetries } from './retry';
import { hasReportedPatch, previousStepOutputs, reportedPatch, workflowTurnBinding } from './turn-binding';
import { runStepTurn } from './run-step-turn';
import { stopWorkflowSandbox } from './sandbox-workspace';

async function loadPlan(id: string) {
  const { data, error } = await supabaseAdmin.from('instance_plans').select('*').eq('id', id).single();
  if (error || !data || data.id !== id) throw new Error('Run plan not found');
  return data;
}

async function admit(plan: any) {
  if (plan.metadata?.workflow_run !== true) throw new Error('Plan is not a workflow run');
  if (plan.metadata.pre_response_only === true) throw new Error('Channel message runs require bounded execution');
  if (await isConnectorWorkflow(plan.instance_id)) throw new Error('Scheduled connector runs cannot use the ordinary runner.');
  if (isProcurementWorkflowTable(plan.metadata.trigger_payload?.table)) {
    const { data, error } = await supabaseAdmin.from('remote_instances').select('site_id, user_id').eq('id', plan.instance_id).maybeSingle();
    if (error || !data || data.site_id !== plan.site_id || data.user_id !== plan.user_id) throw new Error('Procurement workflow instance is not accessible');
    await assertProcurementWorkflowActorAccess(data.site_id, data.user_id);
  }
}

/** Select from acknowledged public results only. Failed steps have an attempt
 * policy; a healthy step can accumulate arbitrarily many ready turns. */
function selectStep(steps: any[]): { step: any; skip?: true } | { final: 'failed' | 'completed' } {
  for (const step of steps) {
    if (['completed','cancelled'].includes(step.status)) continue;
    if (!shouldRunWorkflowStep(step, steps)) return { step, skip: true };
    if (step.status !== 'failed') return { step };
    // A historical transport exception does not authorize a new attempt or a
    // downstream error handler (which might itself repeat the uncertain write).
    if (step.result?.status !== 'failed' || typeof step.result.error?.retryable !== 'boolean') throw new UnsafeWorkflowState();
    if (step.result.error.retryable && canRetryStep(step.retry_count ?? 0, resolveMaxRetries(step.max_retries))) {
      return { step };
    }
    if (!steps.some(child => step.metadata?.node_id && child !== step && child.metadata?.parent_node_id === step.metadata.node_id && shouldRunWorkflowStep(child, steps))) {
      return { final: 'failed' };
    }
  }
  return { final: 'completed' };
}

type Result = { run_plan_id: string; status: string; steps_completed: number };
class LostClaim extends Error {}
class UnsafeWorkflowState extends Error {}
const stops = ['credit_exhausted', 'plan_context_overflow', 'provider_rejected', 'no_progress', 'reconciliation_required'];
function pausedStatus(plan: any): string {
  const reason = plan.metadata?.workflow_stop_reason;
  return stops.includes(reason) ? reason : 'paused';
}
const active = (status: string) => status === 'pending' || status === 'in_progress';
const terminal = (s: string): s is 'completed' | 'cancelled' | 'failed' => ['completed','cancelled','failed'].includes(s);

/** Exactly one authorized model turn at most. Only `checkpointed` instructs a
 * durable caller to enqueue another slice. Do not retry throws or other stops. */
export async function advanceWorkflowPlan(runPlanId: string, options?: { deadline?: number }): Promise<Result> {
  const candidate = await loadPlan(runPlanId);
  await admit(candidate);
  const stopped = (status: string) => ({ run_plan_id: runPlanId, steps_completed: candidate.steps_completed || 0, status });
  if (!active(candidate.status) && !terminal(candidate.status)) return stopped(candidate.status === 'paused' ? pausedStatus(candidate) : 'not_runnable');
  if (options?.deadline !== undefined && Date.now() >= options.deadline) return stopped('deadline_reached');
  const routing = await getPlanRouting(runPlanId, candidate.site_id);
  return withAssistantRouting(candidate.site_id, routing, async () => {
    const claim = await claimWorkflowRunExecution(runPlanId);
    if (!claim) return { run_plan_id: runPlanId, steps_completed: candidate.steps_completed || 0,
      status: terminal(candidate.status) || candidate.status === 'paused' ? candidate.status : 'already_running' };

    // Nothing selected from the pre-claim row is executable. It may refer to
    // the previous step/attempt, before another worker's final acknowledgement.
    const plan = await loadPlan(runPlanId);
    const result = (status: string): Result => ({ run_plan_id: runPlanId, status, steps_completed: plan.steps_completed || 0 });
    if (plan.site_id !== candidate.site_id || plan.instance_id !== candidate.instance_id || plan.user_id !== candidate.user_id) return result('ownership_lost');
    try { await admit(plan); } catch { return result('admission_denied'); }
    const token = claim.token;
    const patch = async (changes: WorkflowPlanPatch) => {
      plan.updated_at = await patchWorkflowPlan(runPlanId, token, plan.updated_at, changes);
      const { active_sandbox_id, stop_reason, ...fields } = changes;
      Object.assign(plan, fields);
      if (active_sandbox_id) plan.metadata.active_sandbox_id = active_sandbox_id;
      if (stop_reason) plan.metadata.workflow_stop_reason = stop_reason;
    };
    const assertClaim = async () => {
      if (!await renewWorkflowRunExecutionClaim(runPlanId, token)) throw new LostClaim();
    };
    const finish = async (status: 'pending' | 'completed' | 'failed' | 'cancelled', exposed: string = status) => {
      if (!await finishWorkflowRunExecution(runPlanId, token, status)) return result('ownership_lost');
      return result(exposed);
    };
    const stopSandbox = async () => {
      if (!plan.metadata.active_sandbox_id) return;
      await assertClaim(); // never stop a new owner's attached workspace
      await stopWorkflowSandbox(plan.metadata.active_sandbox_id, { planId: plan.id, siteId: plan.site_id });
    };
    const park = async (reason: 'credit_exhausted' | 'plan_context_overflow' | 'provider_rejected' | 'no_progress' | 'reconciliation_required', safe = false) => {
      if (!active(plan.status)) return result(reason);
      await patch({ status: 'paused', stop_reason: reason });
      await stopSandbox();
      // Only a ready, acknowledged private cursor permits release to pending.
      // Ambiguous work stays fenced even if someone manually changes the plan.
      return safe ? await finish('pending', reason) : result(reason);
    };

    try {
      // A different open step is not an absent checkpoint. Check the journal
      // even if all public steps look complete or a legacy step was reordered.
      let cp = await readActiveWorkflowTurn(runPlanId, token);
      if (plan.status === 'cancelled') {
        // Cancellation stops execution; it is not a receipt for an in-flight
        // business effect. Keep the private evidence for reconciliation.
        await stopSandbox();
        return await finish('cancelled');
      }
      if (!active(plan.status) && !terminal(plan.status)) {
        const status = plan.status === 'paused' ? pausedStatus(plan) : 'not_runnable';
        if (plan.status === 'paused') await stopSandbox();
        return cp?.phase === 'ready' ? await finish('pending', status) : result(status);
      }
      if (cp?.phase === 'running') return await park('reconciliation_required');
      if (!Array.isArray(plan.steps)) return await park('reconciliation_required');
      const steps = [...plan.steps].sort((a, b) => a.order - b.order);
      if (new Set(steps.map(s => s.id)).size !== steps.length || steps.some(s => typeof s.id !== 'string' || !s.id ||
        !['pending','in_progress','failed','cancelled','completed'].includes(s.status) ||
        !Number.isSafeInteger(s.retry_count ?? 0) || (s.retry_count ?? 0) < 0 || (s.status === 'in_progress' && s.id !== cp?.stepId))) {
        return await park('reconciliation_required');
      }
      const progress = () => {
        const count = steps.filter(s => s.status === 'completed').length;
        return { steps_completed: count, progress_percentage: steps.length ? Math.round(count / steps.length * 100) : 100 };
      };
      const projectStep = async (step: any, fields: Record<string, unknown>) => {
        const updated = { ...step, ...fields };
        const all = plan.steps.map((s: any) => s.id === step.id ? updated : s);
        steps[steps.indexOf(step)] = updated;
        await patch({ steps: all, ...progress(), status: 'in_progress',
          ...(!plan.started_at && { started_at: new Date().toISOString() }) });
      };
      const applyReport = async (report: WorkflowTurnCheckpoint) => {
        const pos = steps.findIndex(s => s.id === report.stepId);
        const step = steps[pos];
        if (!step || !report.payload?.result) throw new UnsafeWorkflowState();
        const payload = report.payload, attempt = step.retry_count ?? 0;
        const prev = previousStepOutputs(steps, pos);
        const originalAttempt = step.status === 'failed' ? attempt - 1 : attempt;
        const alreadyApplied = originalAttempt >= 0 && workflowTurnBinding(plan, step, prev, originalAttempt) === report.binding &&
          hasReportedPatch(step, payload, originalAttempt);
        if (!alreadyApplied) {
          if (!active(plan.status) || step.status !== 'in_progress' || workflowTurnBinding(plan, step, prev) !== report.binding ||
              !shouldRunWorkflowStep(step, steps)) throw new UnsafeWorkflowState();
          await projectStep(step, reportedPatch(payload, attempt));
        }
        // Never clear before the public CAS acknowledgement or an exact readback.
        await clearWorkflowTurn(runPlanId, token, report.stepId, report.version);
      };

      let consumed = false;
      if (cp?.phase === 'reported') {
        await applyReport(cp);
        cp = null;
        consumed = true; // Recovery is a projection-only slice, not a retry.
      }
      if (terminal(plan.status)) {
        if (cp) return result('reconciliation_required');
        await stopSandbox();
        return await finish(plan.status);
      }

      for (;;) { // deterministic bookkeeping only; never a loop over model turns
        const next = selectStep(steps);
        if (cp && (!('step' in next) || next.step.id !== cp.stepId || next.skip)) return await park('reconciliation_required');
        if ('final' in next) {
          await patch({ status: next.final, completed_at: new Date().toISOString(), ...progress() });
          await stopSandbox();
          return await finish(next.final);
        }
        const step = next.step;
        if (next.skip) { await projectStep(step, { status: 'cancelled', completed_at: new Date().toISOString() }); continue; }
        if (consumed) return await finish('pending', 'checkpointed');
        const prev = previousStepOutputs(steps, steps.indexOf(step));
        const binding = workflowTurnBinding(plan, step, prev);
        if (cp && (cp.binding !== binding || !cp.payload || step.status !== 'in_progress')) return await park('reconciliation_required');
        // The private stop intent is part of the acknowledged settlement. A
        // crash before the public pause was projected must never look runnable.
        if (cp?.payload?.stopReason && !cp.resumeAuthorized) return await park(cp.payload.stopReason, true);
        if (options?.deadline !== undefined && Date.now() >= options.deadline) {
          if (cp) return await finish('pending', 'deadline_reached');
          return result('deadline_reached');
        }
        await assertClaim();
        const running = await beginWorkflowTurn(runPlanId, token, step.id, cp?.version ?? 0, binding);
        // Also CAS the selected public revision before provisioning or inference,
        // including on resume. Do not follow an unacknowledged write with effects.
        await projectStep(step, { status: 'in_progress', started_at: step.started_at || new Date().toISOString() });
        const assertActive = async () => {
          await assertClaim();
          const fresh = await loadPlan(runPlanId);
          if (fresh.updated_at !== plan.updated_at || fresh.status !== 'in_progress' ||
            fresh.user_id !== plan.user_id || fresh.site_id !== plan.site_id || fresh.instance_id !== plan.instance_id) throw new LostClaim();
          if (options?.deadline !== undefined && Date.now() >= options.deadline) throw new Error('Workflow deadline reached');
        };
        let turn;
        let writingSandboxId = false;
        try {
          turn = await runStepTurn(plan, step, steps, prev, cp?.payload ?? null, async id => {
            writingSandboxId = true;
            await patch({ active_sandbox_id: id });
            writingSandboxId = false;
          }, assertActive, `${binding}:${running}`);
        } catch (error) {
          if (error instanceof LostClaim || writingSandboxId) throw error;
          return await park('reconciliation_required');
        }
        if (!('payload' in turn)) return await park(turn.status);
        await assertClaim();
        const phase = turn.status === 'reported' ? 'reported' : 'ready';
        const stopReason = turn.status === 'ready' || turn.status === 'reported' ? undefined : turn.status;
        const version = await settleWorkflowTurn(runPlanId, token, step.id, running, binding, phase,
          stopReason ? { ...turn.payload, stopReason } : turn.payload);
        if (stopReason) return await park(stopReason, true);
        if (phase === 'ready') return await finish('pending', 'checkpointed');
        await applyReport({ stepId: step.id, phase, version, binding, payload: turn.payload });
        cp = null;
        consumed = true;
      }
    } catch (err) {
      if (err instanceof UnsafeWorkflowState) {
        try { return await park('reconciliation_required'); } catch { return result('reconciliation_required'); }
      }
      // Never clear/release/re-dispatch on an ambiguous begin, business effect,
      // result projection, settlement, or release. Read the journal on reclaim.
      return result(err instanceof LostClaim ? 'ownership_lost' : 'reconciliation_required');
    }
  });
}