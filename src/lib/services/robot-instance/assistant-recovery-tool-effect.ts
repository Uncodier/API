import type { RecoveryToolObservation } from './assistant-recovery-context';

// Inspect the execution envelope, not arbitrary business rows, prose, errors or
// model-supplied instructions. Never invoke a getter on a live tool result.
const unreadable = Symbol('unreadable');
function field(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object') return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && !('value' in descriptor) ? unreadable : descriptor?.value;
  } catch { return unreadable; }
}

function envelope(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  if (/^\s*\{/.test(value)) {
    // Completed transcripts can contain the full receipt, well beyond the
    // 1 KiB observation limit. Do not allocate unbounded JSON for a live tool.
    if (value.length <= 2 * 1024 * 1024) {
      try { return JSON.parse(value); } catch { /* partial JSON is not a receipt */ }
    }
    return unreadable;
  }
  // These are the summary writer's loss markers, not execution outcomes.
  if (value.endsWith('…[truncated]') || /^\[(?:truncated[:\]]|unavailable\]|data URI omitted\])/.test(value)) return unreadable;
  return undefined;
}

// Router output has a fixed envelope: a native TOOL_OUTCOME_UNKNOWN receipt
// begins with success:false. Do not turn a legacy, clipped success:true read
// into a new restriction just because its large business payload lost its tail.
// Match the *first* top-level field only, never a nested success or prose.
function clippedSuccessfulReturn(raw: unknown): boolean {
  return typeof raw === 'string' && raw.endsWith('…[truncated]') && /^\s*\{\s*"success"\s*:\s*true\s*,/.test(raw);
}

function receiptSignal(raw: unknown, routed = false): 'unconfirmed' | 'unreadable' | undefined {
  const value = envelope(raw);
  if (value === unreadable) return clippedSuccessfulReturn(raw) ? undefined : 'unreadable';
  const code = field(value, 'code');
  const failed = field(value, 'success') === false;
  if (code === 'TOOL_OUTCOME_UNKNOWN' || (failed && field(value, 'automatic_retry') === false &&
      (field(value, 'status') === 'outcome_unconfirmed' || field(field(value, 'recovery'), 'action') === 'reconcile'))) {
    return 'unconfirmed';
  }
  // A nested native failure can also be wrapped by tools({action:'call'}).
  // Never scan the body of a successful read for strings resembling a receipt.
  if (!routed && failed && typeof field(value, 'name') === 'string') {
    const nested = receiptSignal(field(value, 'result'), true);
    if (nested) return nested;
  }
  // Old summaries can be valid JSON yet omit the top-level control fields.
  if (code === unreadable || (field(value, '[truncated]') !== undefined && field(value, 'success') !== true)) return 'unreadable';
}

function discoveryOnly(name: unknown, args: unknown): boolean {
  if (name === 'skill_lookup') return true;
  if (name !== 'tools' && name !== 'tool_lookup' && name !== 'use_composio_tools') return false;
  const action = field(envelope(args), 'action');
  return action === 'search' || action === 'describe' || action === 'list' || (name === 'tools' && action === 'explore');
}

export function hasUnknownToolEffect(result: unknown, name: unknown, args: unknown): boolean {
  const signal = receiptSignal(result);
  return signal === 'unconfirmed' || (signal === 'unreadable' && !discoveryOnly(name, args));
}

export function observationHasUnknownToolEffect(observation: RecoveryToolObservation): boolean {
  // New writers check the raw result *before* privacy projection/truncation.
  // false means no signal was reported; it is not proof the operation succeeded.
  return observation.outcome === 'returned' && (observation.reportedUnknownEffect ??
    hasUnknownToolEffect(observation.result, observation.name, observation.args));
}

/** Logs store a different envelope: their transport/error summary is outside
 * the actual tool output. Do not inspect arbitrary fields in the business data. */
export function legacyLogHasUnknownToolEffect(result: unknown, name: unknown, args: unknown): boolean {
  const log = envelope(result);
  return hasUnknownToolEffect(log, name, args) || (field(log, 'success') !== true &&
    hasUnknownToolEffect(field(log, 'output'), name, args));
}

/** A previous-generation takeover may have cleared both the ring and tool
 * messages, retaining only these bounded JSON evidence records. Never interpret
 * surrounding prose as control metadata. This can only tighten recovery. */
export function interruptedContextHasUnknownToolEffect(context: string | undefined): boolean {
  if (!context) return false;
  for (const line of context.split('\n')) {
    if (!line.startsWith('{')) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row?.outcome === 'returned' && typeof row.name === 'string' && typeof row.args === 'string') {
      if (row.effect === 'unconfirmed' || (row.effect !== 'not_reported' && hasUnknownToolEffect(row.result, row.name, row.args))) return true;
    } else if (row?.log_type === 'tool_call' && typeof row.tool_name === 'string' &&
        (row.effect === 'unconfirmed' || (row.effect !== 'not_reported' && legacyLogHasUnknownToolEffect(row.tool_result, row.tool_name, row.tool_args)))) {
      return true;
    }
  }
  return false;
}

/** Inspect only tool replies in the validated checkpoint. Previous versions
 * cleared the observation ring on save; the receipt may be the only evidence. */
export function checkpointHasUnknownToolEffect(messages: readonly unknown[], host?: 'orphan'): boolean {
  const calls = new Map<string, unknown>();
  for (const message of messages) {
    if (field(message, 'role') === 'assistant') {
      const entries = field(message, 'tool_calls');
      if (Array.isArray(entries)) for (const call of entries) {
        const id = field(call, 'id');
        if (typeof id === 'string') calls.set(id, field(call, 'function'));
      }
    } else if (field(message, 'role') === 'tool') {
      const id = field(message, 'tool_call_id');
      const call = typeof id === 'string' ? calls.get(id) : undefined;
      const content = field(message, 'content');
      if (hasUnknownToolEffect(content, field(call, 'name') ?? field(message, 'name'), field(call, 'arguments'))) {
        // Only this host pins instance_history to the read-only native handler.
        // A failed page fetch is not an uncertain mutation. Require BOTH the
        // dispatched router target and its named failure envelope; never infer
        // safety from user prose, an unpaired reply, or the error code alone.
        if (host === 'orphan' && field(call, 'name') === 'tools' && field(message, 'name') === 'tools') {
          const args = envelope(field(call, 'arguments')), reply = envelope(content);
          if (field(args, 'action') === 'call' && field(args, 'name') === 'instance_history' &&
              field(reply, 'name') === 'instance_history' && field(reply, 'success') === false && field(reply, 'code') === 'TOOL_OUTCOME_UNKNOWN') continue;
        }
        return true;
      }
    }
  }
  return false;
}