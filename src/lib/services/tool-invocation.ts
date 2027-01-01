import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

// Private execution metadata. Never accept an idempotency key from tool arguments.
const calls = new AsyncLocalStorage<string>();

export function withToolInvocation<T>(id: string, run: () => T): T {
  if (typeof id !== 'string' || !id.trim()) throw Error('Missing tool call ID');
  return calls.run(id, run);
}

// The caller must additionally scope this digest to the authenticated unit of work.
export function toolCallKey(id = calls.getStore()) {
  return id ? createHash('sha256').update(JSON.stringify(['tool-call:v1', id])).digest('hex') : undefined;
}