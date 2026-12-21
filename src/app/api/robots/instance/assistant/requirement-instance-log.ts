import { createHash } from 'node:crypto';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { createRedactor, redactData } from '@/lib/harness/security';
import type { RequirementRun } from '@/lib/harness/requirement-types';

export interface RequirementLogEvent {
  key: string;
  log_type: string;
  message: string;
  tool_name?: string;
  tool_call_id?: string;
  tool_args?: any;
  tool_result?: any;
  is_error?: boolean;
  details?: Record<string, unknown>;
}

function eventId(run: RequirementRun, key: string) {
  const hex = createHash('sha256').update(`${run.siteId}:${run.instanceId}:${run.sessionId}:${key}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Older snapshots omit generation, but the host wrote this exact event before saving the receipt. */
export async function readLegacyFinishGeneration(run: RequirementRun, key: string, callId: string): Promise<number> {
  const { data, error } = await supabaseAdmin.from('instance_logs').select('details')
    .eq('id', eventId(run, key)).eq('site_id', run.siteId).eq('instance_id', run.instanceId).eq('user_id', run.userId)
    .eq('log_type', 'tool_result').eq('tool_name', 'finish_task').eq('tool_call_id', callId)
    .eq('trusted_user_action', false).eq('is_error', false).maybeSingle();
  const details = data?.details;
  if (error || details?.execution_mode !== 'requirement' || details.event_key !== key ||
      details.requirement_id !== run.requirementId || details.session_id !== run.sessionId ||
      !Number.isSafeInteger(details.execution_generation) || details.execution_generation < 0) {
    throw new Error('Requirement finish provenance unavailable');
  }
  return details.execution_generation;
}

/** Stable IDs make receipt retries safe; never replay an effect for a log failure. */
export async function writeRequirementInstanceLog(run: RequirementRun, event: RequirementLogEvent,
  redact: (value: string) => string = createRedactor()): Promise<void> {
  const id = eventId(run, event.key);
  const { key, details, ...payload } = redactData(event, redact) as RequirementLogEvent;
  const { error } = await supabaseAdmin.from('instance_logs').upsert({
    ...payload, id, instance_id: run.instanceId, site_id: run.siteId, user_id: run.userId,
    level: event.is_error ? 'error' : 'info', trusted_user_action: false,
    details: { ...details, event_key: key, execution_mode: 'requirement',
      requirement_id: run.requirementId, session_id: run.sessionId, run_id: run.runId,
      execution_generation: run.executionGeneration },
  }, { onConflict: 'id', ignoreDuplicates: true });
  if (error) {
    const failure = new Error('Instance execution audit persistence unavailable');
    failure.name = 'RecoveryError';
    throw failure;
  }
}