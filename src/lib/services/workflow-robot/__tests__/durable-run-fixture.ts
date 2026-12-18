/** Offline journal mock: every read is detached (like a different worker) and
 * a rejected projection cannot silently advance the caller's public revision. */
export function journalFixture(getPlan: () => any) {
  let row: any = null, revision = 0;
  const same = (value: unknown, expected: unknown) => { if (value !== expected) throw new Error('Test CAS conflict'); };
  return {
    readActiveWorkflowTurn: async () => structuredClone(row),
    authorizeResume: () => {
      if (row?.phase !== 'ready' || !row.payload.stopReason || getPlan().status !== 'paused') throw new Error('Unsafe fixture resume');
      row.resumeAuthorized = true;
      getPlan().status = 'in_progress';
      delete getPlan().metadata.workflow_stop_reason;
    },
    beginWorkflowTurn: async (_plan: string, _token: string, step: string, version: number, binding: string) => {
      same(row?.version ?? 0, version);
      if (row && (row.stepId !== step || row.binding !== binding || row.phase !== 'ready')) throw new Error('Unsafe test dispatch');
      if (row?.payload?.stopReason && !row.resumeAuthorized) throw new Error('Unconsumed test pause');
      row = { stepId: step, binding, version: version + 1, phase: 'running', payload: null };
      return row.version;
    },
    settleWorkflowTurn: async (_plan: string, _token: string, step: string, version: number, binding: string, phase: string, payload: any) => {
      same(row.phase, 'running'); same(row.stepId, step); same(row.version, version); same(row.binding, binding);
      row = { ...row, version: version + 1, phase, payload: structuredClone(payload) };
      return row.version;
    },
    clearWorkflowTurn: async (_plan: string, _token: string, step: string, version: number) => {
      same(row.phase, 'reported'); same(row.stepId, step); same(row.version, version); row = null;
    },
    patchWorkflowPlan: async (_plan: string, _token: string, expected: string, changes: any) => {
      const plan = getPlan(); same(plan.updated_at, expected);
      const { active_sandbox_id, stop_reason, ...patch } = structuredClone(changes);
      if (active_sandbox_id) plan.metadata.active_sandbox_id = active_sandbox_id;
      if (stop_reason) plan.metadata.workflow_stop_reason = stop_reason;
      Object.assign(plan, patch, { updated_at: `r${++revision}` });
      return plan.updated_at as string;
    },
  };
}

/** Use a real capture and its own reply in a correlated model tool roundtrip. */
export async function submit(context: any, history: any[], args: any) {
  const receipt = await context.customTools.find((tool: any) => tool.name === 'plan_result').execute(args);
  if (receipt.accepted !== true) throw new Error('Fixture report was rejected');
  const id = `call_${history.length}`;
  return { messages: [...history, { role: 'assistant', content: null, tool_calls: [{ id, type: 'function',
    function: { name: 'plan_result', arguments: JSON.stringify(args) } }] },
  { role: 'tool', tool_call_id: id, name: 'plan_result', content: JSON.stringify(receipt) }], isDone: false, text: '' };
}