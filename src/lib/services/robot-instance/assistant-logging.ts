import { supabaseAdmin } from '@/lib/database/supabase-client';
import { type NodeResult, buildInitialNodeResult } from './node-result-collector';
import { assistantRuntimeProvenance } from './assistant-context-version';
import type { NodeContextRef } from './assistant-streaming-logs';
import { AssistantExecutionBoundaryError, type AssistantExecutionBoundary } from './assistant-execution-boundary';
import { connectorObservation, observedToolName } from '@/lib/connectors/connector-observation';
import { projectPlanReportArgs, safePlanReportText } from './plan-report-text';
import {
  normalizeToolOperationResult,
  toolOperationOutcomeToSuccess,
} from '@/lib/services/tool-operation-result';
export {
  createNodeStreamingCallbacks,
  createStreamingLogCallbacks,
  createThinkingStreamLogCallbacks,
} from './assistant-streaming-logs';
export type { NodeContextRef } from './assistant-streaming-logs';

/** Preserve provider-reported usage; missing actual cost is unknown, not zero. */
function loggedUsage(usage: any): Record<string, unknown> {
  if (!usage) return {};
  const promptTokens = usage.promptTokens ?? usage.prompt_tokens ?? usage.input_tokens;
  const completionTokens = usage.completionTokens ?? usage.completion_tokens ?? usage.output_tokens;
  const totalTokens = usage.totalTokens ?? usage.total_tokens ??
    (typeof promptTokens === 'number' && typeof completionTokens === 'number'
      ? promptTokens + completionTokens : undefined);
  return {
    ...usage,
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

/**
 * Create onStep callback handler for assistant execution
 * Logs steps and tool calls in real-time during execution
 * When streamingLogId is provided, UPDATE that existing log instead of INSERT (streaming path)
 */
export function createAssistantOnStepHandler(
  instance_id: string | undefined,
  site_id: string | undefined,
  user_id: string | undefined,
  provider: string,
  plan_id?: string,
  step_id?: string,
  requirement_id?: string,
  instance_node_id?: string,
  options?: { desktopHandoff?: true; strict?: boolean; redact?: (value: string) => string; standalonePlanStep?: true; requirementRun?: AssistantExecutionBoundary['requirementRun'] },
) {
  const provenance = { ...assistantRuntimeProvenance(),
    ...options?.requirementRun,
    execution_mode: options?.requirementRun ? 'requirement' : instance_node_id ? 'node' : 'conversation',
    ...(instance_node_id ? { instance_node_id } : {}) };
  return async (step: any, meta?: { streamingLogId?: string }) => {
    try {
    // Redact a detached serialized copy before deriving any console or database payload.
    if (options?.redact) step = JSON.parse(options.redact(JSON.stringify(step)));
    // A cancellation request (even a rejected call) carries no publishable
    // text. Siblings, narration, result envelopes and IDs can echo it. Do not
    // mutate the transcript used by the native executor/evidence checker.
    const stopBatch = plan_id && step_id && !requirement_id && step.toolCalls?.some((c: any) => {
      if (c.toolName === 'plan_result') return c.args?.status === 'cancelled';
      if (c.toolName !== 'tools' || c.args?.name !== 'plan_result') return false;
      try { return (typeof c.args.args === 'string' ? JSON.parse(c.args.args) : c.args.args)?.status === 'cancelled'; }
      catch { return true; }
    });
    const calls = ((step.toolCalls ?? []) as any[]).map(call => {
      const id = call.id ?? call.toolCallId;
      const result = id == null ? undefined : step.toolResults?.find((tr: any) => tr.toolCallId === id);
      const reportCall = !stopBatch && options?.standalonePlanStep && (call.toolName === 'plan_result' ||
        (call.toolName === 'tools' && call.args?.action === 'call' && call.args.name === 'plan_result'));
      let reportArgs;
      if (reportCall) {
        let args = call.toolName === 'tools' ? call.args.args : call.args;
        if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = null; } }
        const ack = call.toolName === 'tools' ? result?.result?.result : result?.result;
        reportArgs = ack?.accepted === true && ack.success === true && ack.reported_status === args?.status
          ? projectPlanReportArgs(args) : { report:'not_accepted' };
      }
      return { call, result, reportArgs, observation: stopBatch ? {private_arguments:true} : connectorObservation(call.toolName, call.args,
        result?.result ?? result?.content ?? result?.cleanedResult) };
    });
    // Prose and sibling calls in this same model message may repeat HR inputs.
    // Streaming before tool identification is NOT a private input channel.
    const hrStep = calls.some(({ observation }) => observation && 'tool_origin' in observation && observation.tool_origin === 'hr');
    const reportStep = calls.some(c => c.reportArgs !== undefined);
    const text = stopBatch ? 'Plan stop requested; settlement not confirmed.' : hrStep ? 'Private tool step.' : reportStep ? safePlanReportText(step.text, 16_000) : step.text;
    // Log step information
    if (!options?.desktopHandoff) console.log(`₍ᐢ•(ܫ)•ᐢ₎ [ASSISTANT STEP] Text: ${text?.substring(0, 100) || 'No text'}...`);
    if (step.toolCalls?.length > 0) {
      console.log(`₍ᐢ•(ܫ)•ᐢ₎ [ASSISTANT STEP] Tool calls: ${step.toolCalls.length}`);
    }

    // Only log if instance_id is provided
    if (!instance_id) {
      if (options?.strict) throw new AssistantExecutionBoundaryError();
      return;
    }

    const logMessage = text?.trim() || 'Assistant step execution';
    const logPayload = {
      message: logMessage,
      tokens_used: loggedUsage(step.usage),
      details: {
        provider: step.provider || provider,
        ...(step.model ? { model: step.model } : {}),
        ...(step.generationId ? { generation_id: step.generationId } : {}),
        response_type: 'assistant_step',
        raw_text: text,
        total_tool_calls: step.toolCalls?.length || 0,
        ...(plan_id ? { plan_id } : {}),
        ...(step_id ? { step_id } : {}),
        ...(requirement_id ? { requirement_id } : {}),
        ...provenance,
      },
    };

    let parentLogId: string;

    if (meta?.streamingLogId) {
      // Streaming path: UPDATE the log we created during streaming
      const { error: updateError } = await supabaseAdmin
        .from('instance_logs')
        .update(logPayload)
        .eq('id', meta.streamingLogId);

      if (updateError) {
        if (options?.strict) throw new AssistantExecutionBoundaryError('assistant_log_failed');
        console.error('❌ Error updating streaming assistant step log:', updateError);
        return;
      }
      parentLogId = meta.streamingLogId;
    } else {
      // Non-streaming path: INSERT new log
      const { data: parentLogData, error: parentLogError } = await supabaseAdmin
        .from('instance_logs')
        .insert({
          log_type: 'agent_action',
          level: 'info',
          ...logPayload,
          instance_id: instance_id,
          site_id: site_id,
          user_id: user_id,
        })
        .select()
        .single();

      if (parentLogError) {
        if (options?.strict) throw new AssistantExecutionBoundaryError('assistant_log_failed');
        console.error('❌ Error saving assistant step log:', parentLogError);
        return;
      }
      parentLogId = parentLogData?.id;
      if (!parentLogId && options?.strict) throw new AssistantExecutionBoundaryError('assistant_log_failed');
    }

    // Log individual tool calls if any
    if (step.toolCalls && step.toolCalls.length > 0 && parentLogId) {
      let savedToolCalls = 0;
      let failedToolCalls = 0;

      for (const { call: toolCall, result: toolResult, reportArgs, observation: classified } of calls) {
        const toolName = observedToolName(toolCall.toolName);
        const observation = classified ?? (hrStep ? { private_arguments: true } : undefined);
        const loggedArgs = observation ?? reportArgs ?? toolCall.args;
        // Extract and save thought_process as a thinking log if present
        if (loggedArgs && typeof loggedArgs.thought_process === 'string' && loggedArgs.thought_process.trim() !== '') {
          const { error: thinkingLogError } = await supabaseAdmin.from('instance_logs').insert({
            log_type: 'thinking',
            level: 'info',
            message: loggedArgs.thought_process,
            details: {
              provider,
              response_type: 'reasoning',
              ...(options?.requirementRun ? provenance : {}),
              tool_name: toolName,
              tool_call_id: toolCall.id || toolCall.toolCallId,
              ...(plan_id ? { plan_id } : {}),
              ...(step_id ? { step_id } : {}),
              ...(requirement_id ? { requirement_id } : {}),
            },
            instance_id: instance_id,
            site_id: site_id,
            user_id: user_id,
            parent_log_id: parentLogId,
          });

          if (thinkingLogError) {
            if (options?.strict) throw new AssistantExecutionBoundaryError('assistant_log_failed');
            console.error(`❌ Error saving thought_process log for ${toolName}:`, thinkingLogError);
          } else {
            console.log(`₍ᐢ•(ܫ)•ᐢ₎ [THINKING] Saved thought_process for ${toolName}`);
          }
        }

        // Extract screenshot if it's a computer tool
        let screenshotBase64 = null;
        if (!observation && toolResult && toolName === 'computer') {
          screenshotBase64 = toolResult.base64Image || null;
        }
        const operation = toolResult
          ? normalizeToolOperationResult(
              toolResult.cleanedResult ?? toolResult.result ?? toolResult.content,
              { transportError: toolResult.isError === true },
            )
          : undefined;

        const { error: toolLogError } = await supabaseAdmin.from('instance_logs').insert({
          log_type: 'tool_call',
          level: 'info',
          message: `${toolName}: ${loggedArgs ? Object.entries(loggedArgs).map(([k, v]) => `${k}=${v}`).join(', ') : 'no args'}`,
          tool_name: toolName,
          tool_call_id: stopBatch ? undefined : toolCall.id || toolCall.toolCallId,
          tool_args: loggedArgs || {},
          tool_result: toolResult ? {
            success: toolOperationOutcomeToSuccess(operation?.outcome),
            operation_outcome: operation?.outcome,
            ...(observation ? {} : {
              error: operation?.error || null,
              output: (() => {
                // Clean output of any base64 image and redundant success flags
                const rawOutput = toolResult.result || toolResult.content || '';
                let cleanOutput: any = rawOutput;

                if (typeof rawOutput === 'string') {
                  if (rawOutput.includes('base64,')) {
                    cleanOutput = 'Screenshot captured successfully';
                  }
                } else if (typeof rawOutput === 'object' && rawOutput !== null) {
                  const stripInternalKeys = (obj: any): any => {
                    if (Array.isArray(obj)) return obj.map(stripInternalKeys);
                    if (typeof obj === 'object' && obj !== null) {
                      const copy = { ...obj };
                      delete copy.base64Image;
                      for (const key in copy) {
                        copy[key] = stripInternalKeys(copy[key]);
                      }
                      return copy;
                    }
                    return obj;
                  };
                  cleanOutput = stripInternalKeys(rawOutput);
                }

                return cleanOutput;
              })(),
            })
          } : {},
          screenshot_base64: screenshotBase64,
          parent_log_id: parentLogId,
          duration_ms: step.usage?.duration_ms || null,
          tokens_used: loggedUsage(step.usage),
          details: {
            provider: step.provider || provider,
            ...(step.model ? { model: step.model } : {}),
            ...(step.generationId ? { generation_id: step.generationId } : {}),
            response_type: 'assistant_tool_call',
            tool_sequence_number: step.toolCalls.indexOf(toolCall) + 1,
            total_tool_calls: step.toolCalls.length,
            ...(plan_id ? { plan_id } : {}),
            ...(step_id ? { step_id } : {}),
            ...(requirement_id ? { requirement_id } : {}),
            ...provenance,
          },
          instance_id: instance_id,
          site_id: site_id,
          user_id: user_id,
        });

        if (toolLogError) {
          if (options?.strict) throw new AssistantExecutionBoundaryError('assistant_log_failed');
          console.error(`❌ Error saving tool log for ${toolName}:`, toolLogError);
          failedToolCalls++;
        } else {
          savedToolCalls++;
        }
      }

      if (savedToolCalls > 0 || failedToolCalls > 0) {
        console.log(`₍ᐢ•(ܫ)•ᐢ₎ Tool calls saved: ${savedToolCalls}/${step.toolCalls.length} (${failedToolCalls} failed)`);
      }
    }
    } catch (error) {
      if (options?.strict && error instanceof AssistantExecutionBoundaryError) throw error;
      if (options?.strict) throw new AssistantExecutionBoundaryError();
      throw error;
    }
  };
}

/**
 * Fetch context nodes for a given target node from instance_node_contexts.
 * Returns the referenced nodes with their type, ordered by creation.
 */
export async function fetchNodeContexts(
  targetNodeId: string,
  scope?: { instanceId: string; siteId: string },
): Promise<{
  context_node_id: string;
  type: string;
  node: any;
}[]> {
  const { data: refs, error } = await supabaseAdmin
    .from('instance_node_contexts')
    .select('context_node_id, type')
    .eq('target_node_id', targetNodeId)
    .order('created_at', { ascending: true });

  if (error || !refs || refs.length === 0) return [];

  const nodeIds = refs.map(r => r.context_node_id);
  let nodesQuery = supabaseAdmin
    .from('instance_nodes')
    .select('*')
    .in('id', nodeIds);
  if (scope) {
    nodesQuery = nodesQuery
      .eq('instance_id', scope.instanceId)
      .eq('site_id', scope.siteId);
  }
  const { data: nodes } = await nodesQuery;

  if (!nodes) return [];

  const nodeMap = new Map(nodes.map(n => [n.id, n]));
  return refs
    .filter(r => nodeMap.has(r.context_node_id))
    .map(r => ({
      context_node_id: r.context_node_id,
      type: r.type,
      node: nodeMap.get(r.context_node_id),
    }));
}

/**
 * Batch-create N response nodes as children of a prompt node.
 * Returns array of created node IDs. Optionally links context refs to each.
 */
export async function batchCreateResponseNodes(
  promptNodeId: string,
  promptNode: any,
  count: number,
  contextRefs?: NodeContextRef[]
): Promise<string[]> {
  const initialResult = buildInitialNodeResult(promptNode);
  const rows = Array.from({ length: count }, (_, i) => ({
    instance_id: promptNode.instance_id,
    parent_node_id: promptNodeId,
    parent_instance_log_id: promptNode.parent_instance_log_id,
    type: 'response',
    prompt: promptNode.prompt,
    settings: { ...promptNode.settings, result_index: i },
    status: 'running',
    result: initialResult,
    site_id: promptNode.site_id,
    user_id: promptNode.user_id,
  }));

  const { data, error } = await supabaseAdmin
    .from('instance_nodes')
    .insert(rows)
    .select('id');

  if (error || !data) {
    console.error('[Node Executor] Error batch-creating response nodes:', error);
    throw new Error(`Failed to batch-create response nodes: ${error?.message}`);
  }

  const nodeIds = data.map((d: any) => d.id);
  console.log(`[Node Executor] Batch-created ${nodeIds.length} response nodes for prompt ${promptNodeId}`);

  // Link context refs to each response node
  if (contextRefs && contextRefs.length > 0) {
    const ctxRows = nodeIds.flatMap((nodeId: string) =>
      contextRefs.map(ref => ({
        target_node_id: nodeId,
        context_node_id: ref.context_node_id,
        type: ref.type,
        site_id: promptNode.site_id,
        user_id: promptNode.user_id,
      }))
    );
    const { error: ctxError } = await supabaseAdmin
      .from('instance_node_contexts')
      .insert(ctxRows);
    if (ctxError) console.error('[Node Executor] Error inserting batch context refs:', ctxError);
  }

  return nodeIds;
}

/**
 * Update a single response node during streaming.
 */
export async function updateNodeResult(nodeId: string, result: NodeResult) {
  const { error } = await supabaseAdmin
    .from('instance_nodes')
    .update({
      result,
      status: result.status === 'done' ? 'completed' : 'running',
      updated_at: new Date().toISOString(),
    })
    .eq('id', nodeId);
  if (error) {
    console.error(`[Node Executor] Update error for node ${nodeId}:`, error);
  } else if (result.status === 'done') {
    // If completed, update parent instance log if applicable
    const { data: node } = await supabaseAdmin
      .from('instance_nodes')
      .select('parent_instance_log_id')
      .eq('id', nodeId)
      .single();
      
    if (node?.parent_instance_log_id) {
      const { data: parentLog } = await supabaseAdmin
        .from('instance_logs')
        .select('details')
        .eq('id', node.parent_instance_log_id)
        .single();
        
      if (parentLog) {
        await supabaseAdmin
          .from('instance_logs')
          .update({
            details: {
              ...(parentLog.details as any || {}),
              status: 'completed'
            }
          })
          .eq('id', node.parent_instance_log_id);
      }
    }
  }
}
/**
 * Mark a response node as failed.
 */
export async function failNode(nodeId: string, errorMessage: string) {
  await supabaseAdmin
    .from('instance_nodes')
    .update({
      status: 'failed',
      result: { error: errorMessage },
      updated_at: new Date().toISOString(),
    })
    .eq('id', nodeId);
    
  // Update parent instance log to failed
  const { data: node } = await supabaseAdmin
    .from('instance_nodes')
    .select('parent_instance_log_id')
    .eq('id', nodeId)
    .single();
    
  if (node?.parent_instance_log_id) {
    const { data: parentLog } = await supabaseAdmin
      .from('instance_logs')
      .select('details')
      .eq('id', node.parent_instance_log_id)
      .single();
      
    if (parentLog) {
      await supabaseAdmin
        .from('instance_logs')
        .update({
          details: {
            ...(parentLog.details as any || {}),
            status: 'failed'
          }
        })
        .eq('id', node.parent_instance_log_id);
    }
  }
}
