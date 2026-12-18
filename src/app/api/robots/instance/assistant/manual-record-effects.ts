import type { PlanRecordWriter } from '@/app/api/agents/tools/record/assistantProtocol';
import { fingerprint } from './orphan-effect-receipt';
import { priorRecordEffect, recordEffectHistory } from './record-effect-history';

export function manualRecordEffects(messages: readonly any[]) {
  const history = recordEffectHistory(messages);
  const initialCount = history.entries.length;
  let unconfirmed = false;
  function assertConfirmed() { if (unconfirmed) throw new Error('Plan Records effect requires reconciliation'); }

  const write: PlanRecordWriter = async (action, params, writer, batch) => {
    assertConfirmed();
    let operation: string | undefined, recordId: string | undefined;
    let prior: ReturnType<typeof priorRecordEffect>;
    const reuse = Symbol();
    let reply;
    try {
      reply = await writer(params, async validated => {
        // Canonical core has validated site, actor, defaults and body aliases;
        // this is still before embeddings, insert/update or workflow dispatch.
        unconfirmed = true;
        recordId = (validated as {record_id?:string}).record_id;
        operation = fingerprint(['record', action, validated]);
        prior = priorRecordEffect(history, action, operation, recordId, batch);
        if (prior) throw reuse;
      });
    } catch (err) {
      if (err !== reuse || !prior) {
        if (!unconfirmed) throw err;
        // Stop the remaining tool calls too. The native router and executor
        // explicitly propagate RecoveryError instead of converting it to prose.
        throw Object.assign(new Error('Plan Records effect requires reconciliation'), {name:'RecoveryError'});
      }
      reply = prior;
    }
    const id = reply?.data?.id;
    if (!operation || reply.success !== true || typeof id !== 'string' || !id ||
        (action === 'update' && id.toLowerCase() !== recordId?.toLowerCase())) {
      throw Object.assign(new Error('Plan Records write not confirmed'), {name:'RecoveryError'});
    }
    // A batch normally only returns IDs. Don't persist an entire second copy
    // of every row just to preserve replay evidence. Reuse of a bulk insert
    // later supplies that ID, never invents a historical/current row snapshot.
    const result = batch ? {success:true as const, data:{id}} : { success:true as const, data:reply.data };
    const receipt = {tool:'record' as const, operation, outcome:fingerprint(result),
      ...(prior && {reused:true as const, message:'Prior confirmed outcome; no new operation performed.'})};
    history.entries.push({operation, result, group:batch, reused:!!prior});
    unconfirmed = false;
    return {...result, orphan_effect_receipt:receipt};
  };

  function assertHistory(output: any[]) {
    assertConfirmed();
    // Executing a writer is not evidence that its receipt reached the next
    // inference. Compare the ordered native replies after router serialization
    // and image dehydration, including every item, across checkpoint boundaries.
    const saved = recordEffectHistory(output ?? []);
    if ((history.ambiguous && !saved.ambiguous) || !history.witnesses.every((w, i) => saved.witnesses[i] === w) ||
        saved.entries.length !== history.entries.length ||
        !history.entries.slice(initialCount).every((e, i) => {
          const next = saved.entries[initialCount + i];
          return next.operation === e.operation && next.reused === e.reused && fingerprint(next.result) === fingerprint(e.result);
        })) throw new Error('Plan Records receipt missing or changed');
  }
  return { write, assertConfirmed, assertHistory };
}