import { operationFingerprint } from '@/lib/harness/security';
import { toolCallKey } from '../tool-invocation';

/** Query binding for validation only. Not the identity of a model decision. */
export function searchKey(name: string, raw: unknown): string | undefined {
  if (name !== 'webSearch' && name !== 'tools') return;
  try {
    let args = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const field = (key: string) => Object.getOwnPropertyDescriptor(args, key)?.value;
    if (name === 'tools') {
      if (field('action') !== 'call' || field('name') !== 'webSearch' ||
          field('tool_origin') !== undefined || field('connector_id') !== undefined) return;
      const nested = field('args');
      args = typeof nested === 'string' ? JSON.parse(nested) : nested;
    }
    const value = field('query');
    const query = typeof value === 'string' ? value.trim() : '';
    if (query && query.length <= 8000) return operationFingerprint('webSearch', { query });
  } catch { /* An invalid request cannot be a confirmed search. */ }
}

export type SearchState = 'started' | 'confirmed';

// Older hosts without invocation metadata keep their original ledger scope.
export function searchCallKey(queryKey: string, id?: string) {
  return toolCallKey(id) ?? queryKey;
}

export function priorSearch(state: SearchState) {
  return { success: false, executed: false, effectStarted: false, code: 'TOOL_CALL_ALREADY_EXECUTED',
    previous_outcome: state === 'confirmed' ? 'confirmed' : 'unknown',
    message: 'This tool call was already recorded. No new search was dispatched.' };
}

/** Standalone plan/workflow checkpoints already own a complete, scoped
 * transcript. Require a matched native call/reply, not model-authored prose. */
export function searchHistory(messages: readonly any[]) {
  const calls = new Map<string, string>();
  const states = new Map<string, SearchState>();
  for (const row of messages) {
    if (row?.role === 'assistant' && Array.isArray(row.tool_calls)) {
      for (const call of row.tool_calls) {
        if (call?.function?.name !== 'webSearch' || !call.id) continue;
        const key = searchKey('webSearch', call.function.arguments);
        if (key) calls.set(call.id, searchCallKey(key, call.id));
      }
    } else if (row?.role === 'tool' && (!row.name || row.name === 'webSearch')) {
      const key = calls.get(row.tool_call_id);
      if (!key) continue;
      calls.delete(row.tool_call_id);
      let result;
      try { result = JSON.parse(row.content); } catch { /* Lost receipt stays fenced. */ }
      if (result?.executed === false) continue;
      states.set(key, result?.success === true ? 'confirmed' : 'started');
    }
  }
  return states;
}