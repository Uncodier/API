// Durable step replies can predate the distinct credit status. Only the old
// explicit credit flag is evidence of a billing stop, not exhaustion alone.
export function isPlanCreditStop(receipt: { executionStatus: string; creditExhausted?: boolean }) {
  return receipt.executionStatus === 'insufficient_credits' ||
    (receipt.executionStatus === 'exhausted' && receipt.creditExhausted === true);
}

// A system prompt refresh or media hydration alone is not work. A step may
// produce several complete model/tool batches; all must be acknowledged.
export function advancedConversation(before: any[], after: any[]) {
  if (!Array.isArray(after)) return false;
  const protocol = (rows: any[]) => rows.filter(row => row?.role === 'assistant' || row?.role === 'tool');
  const previous = protocol(before), current = protocol(after);
  if (current.length <= previous.length || previous.some((row,i)=>{
    const next=current[i];
    return row.role!==next.role || row.tool_call_id!==next.tool_call_id ||
      JSON.stringify(row.content)!==JSON.stringify(next.content) ||
      JSON.stringify(row.tool_calls)!==JSON.stringify(next.tool_calls);
  })) return false;
  const ids = new Set(previous.filter(row => row.role === 'tool').map(row => row.tool_call_id));
  const pending = new Set<string>();
  for (const row of current.slice(previous.length)) {
    if (row.role === 'tool') {
      if (!pending.delete(row.tool_call_id) || typeof row.content !== 'string') return false;
      continue;
    }
    if (pending.size) return false;
    const calls = row.tool_calls ?? [];
    if (!Array.isArray(calls)) return false;
    if (!calls.length && !(typeof row.content === 'string' && row.content.trim())) return false;
    for (const call of calls) {
      if (!call?.function?.name || typeof call.id !== 'string' || !call.id || ids.has(call.id)) return false;
      ids.add(call.id); pending.add(call.id);
    }
  }
  return !pending.size;
}

// A verified reviewer can replace its pending marker with a gap without
// appending a synthetic assistant response or changing earlier receipts.
export function advancedReview(before:any[],after:any[]) {
  const pending=before.at(-1), feedback=after?.at(-1);
  return pending?.role==='user' && pending.name==='ask_review_pending_v1' &&
    feedback?.role==='user' && feedback.name==='ask_feedback_v1' && typeof feedback.content==='string' &&
    feedback.content.includes(`review=${pending.content}`) && before.length===after.length &&
    before.slice(0,-1).every((row,index)=>JSON.stringify(row)===JSON.stringify(after[index]));
}
