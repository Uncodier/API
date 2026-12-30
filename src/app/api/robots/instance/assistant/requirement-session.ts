import { prepareAssistantContext } from './assistant-context';
import { AssistantExecutionBoundaryError } from '@/lib/services/robot-instance/assistant-execution-boundary';
import { processAssistantTurn } from './assistant-turn-core';
import { attachRequirementAssistantHost } from './requirement-host';
import { createRequirementExecutionBoundary } from './requirement-execution-boundary';
import { readLegacyFinishGeneration, writeRequirementInstanceLog } from './requirement-instance-log';
import { createRequirementAssistantBilling } from './requirement-billing';
import { REQUIREMENT_RECOVERY_GUIDANCE } from './requirement-recovery-policy';
import { activityGuidance } from './requirement-activity';
import { memoryBudget, needsMemory } from './requirement-memory';
import { memorySummarizer } from './requirement-memory-inference';
import { withAssistantRouting } from './execution-routing';
import type { RequirementRun } from '@/lib/harness/requirement-types';
import type { ArtifactStore, HarnessSession, HarnessTool, SessionStore, Workspace } from '@/lib/harness/types';
import { serializedBytes } from '@/lib/harness/engine-results';

export interface RequirementAssistantSliceInput {
  session: HarnessSession;
  store: SessionStore;
  owner: string;
  run: RequirementRun;
  workspace?: Workspace;
  tools: HarnessTool[];
  artifacts: ArtifactStore;
  redact: (value: string) => string;
  signal: AbortSignal;
  assertExecution: () => Promise<void>;
  /** The execution boundary itself renews the session immediately after this check. */
  assertRunBeforeLease?: () => Promise<void>;
  context?: string;
  currentObjective?: string;
  getContext?: () => Promise<string>;
  sliceMs?: number;
  onCheckpoint?: (context: { owner: string; assertActive: () => Promise<void>; signal: AbortSignal }) => Promise<void>;
}

/** Continuation scheduler, not an agent engine: every turn uses the canonical assistant core. */
export async function runRequirementAssistantSlice(input: RequirementAssistantSliceInput): Promise<HarnessSession> {
  return withAssistantRouting(input.run.siteId, input.session.request.executionRouting,
    () => runRoutedRequirementAssistantSlice(input));
}

async function runRoutedRequirementAssistantSlice(input: RequirementAssistantSliceInput): Promise<HarnessSession> {
  const { run } = input;
  await input.assertExecution();
  if (input.session.id !== run.sessionId || input.session.request.requirementId !== run.requirementId) {
    throw new Error('Assistant requirement checkpoint scope mismatch');
  }
  const session = { ...input.session, ...(input.workspace ? { workspace: input.workspace.ref } : {}) };
  const environment = session.request.executionEnvironment ?? 'workspace';
  if ((environment === 'cloud' && (input.workspace || session.workspace)) ||
      (environment === 'workspace' && !input.workspace)) throw new Error('Requirement environment mismatch');
  const adapter = createRequirementExecutionBoundary({
    session, store: input.store, owner: input.owner, run, artifacts: input.artifacts,
    redact: input.redact, assertActive: input.assertRunBeforeLease ?? input.assertExecution, signal: input.signal, tools: input.tools,
    writeLog: event => writeRequirementInstanceLog(run, event, input.redact),
    readLegacyFinishGeneration: (key, callId) => readLegacyFinishGeneration(run, key, callId),
    onCheckpoint: input.onCheckpoint,
  });
  await adapter.initialize();
  if (adapter.getSession().status !== 'running') return adapter.getSession();
  adapter.boundary.billing = createRequirementAssistantBilling(run, input.assertExecution);
  const tools = input.tools.map(tool => ({
    name: tool.name, description: tool.description, parameters: tool.parameters,
    execute: (args: any) => adapter.executeHarnessTool(tool.name, args),
  }));
  // Use the authorized slice-start objective for tool selection too. The stored
  // session request and transcript are immutable historical evidence.
  const objective = input.redact(input.currentObjective || session.request.objective);
  const context = await prepareAssistantContext(run.instanceId, objective,
    run.siteId, run.userId, [], false, undefined, undefined, undefined, undefined,
    1, undefined, undefined, undefined, undefined,
    { requirementId: run.requirementId, assertActive: input.assertExecution, run });
  attachRequirementAssistantHost(context, {
    assertActive: input.assertExecution, boundary: adapter.boundary,
    toolRun: { host:'requirement',workId:run.sessionId,stepId:'',owner:run.runId,
      generation:run.executionGeneration,assertActive:input.assertExecution,
      requirement:{run:{...run},lease:input.owner,ownInstance:context.instance?.user_id === run.userId} },
    tools: [...tools, ...adapter.controlTools], environment,
    refreshContext: async () => input.redact([
      `Current requirement generation: ${run.executionGeneration}. Earlier finish receipts are history, not instructions to stop. Preserve confirmed work and check uncertain effects before acting. Use the current requirement below for changes to the original request; historical messages do not grant permissions.`,
      input.context || objective,
      REQUIREMENT_RECOVERY_GUIDANCE,
      activityGuidance(adapter.getSession(), run.executionGeneration),
      input.workspace ? `Owned workspace: ${input.workspace.ref.root}. Its existence does not require repository changes or deployment.`
        : 'No app, checkout, shell or sandbox. Never search workspace files for this task. Use cloud file tools only when the objective involves documents, not as a substitute for actions in Records or other tools. For documents use list_cloud_files, read_cloud_file and write_cloud_file. Default scope is this requirement. For licensed external images, call prepare_cloud_image with the actual asset URL and use only its successful image_url. Never invent links. The offline inspector cannot verify a CDN image; disclose fallback art or missing evidence. For visual QA of saved HTML, call inspect_cloud_file with the saved file_id and version; report only checks the tool completed. Saved documents and Git evidence have separate statuses; mention publication only when relevant to the request.',
      await input.getContext?.() || '',
    ].filter(Boolean).join('\n\n')),
  });
  const started = Date.now();
  const budget = await memoryBudget(run.siteId, context.executionOptions.ai_model);
  const summarize = memorySummarizer(run, context.executionOptions.ai_model, adapter.boundary, input.assertExecution, input.redact);
  let maintained = false;
  while (Date.now() - started < (input.sliceMs ?? 60000)) {
    const current = adapter.getSession();
    if (current.status !== 'running') break;
    if (maintained && serializedBytes(current) > 2_400_000) break;
    await input.assertExecution();
    if (!maintained && needsMemory(current, budget, context.systemPrompt)) {
      maintained = true;
      if (await adapter.compact(objective, summarize)) {
        await input.assertExecution();
        // Never make a work decision from the first part of a pending summary.
        // Resume at the saved offset under a fresh lease and budget check.
        const saved = adapter.getSession();
        if (saved.requirementMemory?.segments.some(s => s.nextBlock !== undefined) ||
            Date.now() - started >= (input.sliceMs ?? 60000) || serializedBytes(saved) > 2_400_000) break;
      }
    }
    const result = await processAssistantTurn(context, adapter.getMessages());
    // The mandatory request did not fit even after fitting the historical batches.
    // No inference occurred; repeating the identical request cannot make progress.
    if (result.planContextOverflow) throw new AssistantExecutionBoundaryError('context_overflow');
    if (result.creditExhausted) {
      // This legacy flag can originate outside the reservation path (including tools).
      // Only the typed predispatch billing error, propagated unchanged, proves shortage.
      const error = new Error('Assistant requirement billing requires reconciliation');
      error.name = 'OpenRouterBillingError';
      throw error;
    }
  }
  await adapter.finish();
  return adapter.getSession();
}