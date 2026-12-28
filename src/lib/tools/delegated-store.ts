import { delegatedStore } from '@/lib/canvas/assistant/store';

/** Verify the live bearer against the admitted actor. Expose only delegated RPC access. */
export async function delegatedActorRpc(request: Request, actorId: string) {
  const store = await delegatedStore(request);
  if (store.actor !== actorId) throw Error('Actor unavailable');
  return store.rpc;
}