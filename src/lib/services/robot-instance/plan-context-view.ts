import type { Message } from '@/lib/custom-automation/executor/types';
import { estimatePromptTokens } from './instance-context-budget';

/** Only constructed at request build, before model admission, billing or tools. No provider
 * response, model text or tool error is evidence of a pre-dispatch overflow. */
class PlanContextOverflow extends Error {
  constructor() { super('The required plan instructions and model request do not fit the verified input budget.'); }
}
export function isPlanContextOverflow(error: unknown) { return error instanceof PlanContextOverflow; }

/** Respect the declared output reservation on small models instead of asking
 * their provider for the larger executor default. An input-only limit already
 * excludes completion capacity. A shared window must fit actual max_tokens. */
export function fitPlanWindow(messages: Message[], capacity: { availableTokens: number; reservedOutputTokens: number; inputOnly?: true },
  requestedOutput: number, fixedCost: (output: number) => number, conversation = false) {
  const maxTokens = Math.min(requestedOutput, capacity.reservedOutputTokens || requestedOutput);
  const reserve = capacity.inputOnly ? 0 : Math.max(capacity.reservedOutputTokens, maxTokens);
  const fixed = fixedCost(maxTokens);
  return { maxTokens, messages: fitPlanContext(messages, capacity.availableTokens - reserve,
    rows => fixed + estimatePromptTokens(rows), conversation, conversation) };
}

type Group = { rows: Message[]; pinned: boolean };
// In-process metadata only. JSON from a caller, tool or model cannot mark an
// instruction as optional. The request builder copies enumerable symbols.
const memoryAlternatives = Symbol('requirement memory alternatives');
type MemoryRow = Message & { [memoryAlternatives]?: string[] };
export function markRequirementMemory(row: MemoryRow, alternatives: string[]) {
  row[memoryAlternatives] = alternatives;
}

/** Reserve room for the latest complete batch before spending the remaining
 * window on optional memory. Measure actual wire rows in the payer's units. */
function fitMemory(groups: Group[], budget: number, measure: (rows: Message[]) => number) {
  const memory = groups.find(g => (g.rows[0] as MemoryRow)[memoryAlternatives]);
  if (!memory) return;
  const row = memory.rows[0] as MemoryRow;
  const choices = [row.content!, ...row[memoryAlternatives]!];
  const essential = groups.filter(g => g.pinned && g !== memory).flatMap(g => g.rows);
  const latest = groups.findLast(g => !g.pinned)?.rows ?? [];
  const measured = choices.map(content => ({ content, cost: measure([...essential, { role: 'user', content }]) }));
  const minimal = measured.reduce((a, b) => a.cost < b.cost ? a : b);
  const fixed = minimal.cost;
  const room = Math.max(0, budget - fixed);
  const recentCost = measure([...essential, { role: 'user', content: minimal.content }, ...latest]) - fixed;
  const reserve = recentCost <= room ? Math.max(recentCost, Math.floor(room / 2)) : Math.floor(room / 2);
  const chosen = measured.find(choice => choice.cost <= budget - reserve) ?? minimal;
  memory.rows = [{ role: 'user', content: chosen.content }];
  return true;
}

function groupsFor(messages: Message[], keepVision: boolean): Group[] {
  const groups: Group[] = [];
  const firstUser = messages.findIndex(m => m.role === 'user');
  const lastUser = messages.findLastIndex(m => m.role === 'user');
  // Removing the last image could select a different customer capability/model.
  const vision = keepVision ? messages.findLastIndex(m => Array.isArray(m.content) &&
    m.content.some((p: any) => p.type === 'image_url')) : -1;
  // Follow-up instructions are inserted when explicitly resuming a needs_input step.
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const followup = m.role === 'user' && typeof m.content === 'string' &&
      m.content.startsWith('Follow-up instruction for the pending step:\n');
    const pinned = m.role === 'system' || i === firstUser || i === lastUser || followup || i === vision;
    const rows = [m];
    if (m.role === 'assistant' && m.tool_calls?.length) {
      const ids = new Set(m.tool_calls.map(call => call.id));
      const replies = new Set<string>();
      while (messages[i + 1]?.role === 'tool') {
        const reply = messages[++i];
        rows.push(reply);
        if (reply.tool_call_id) replies.add(reply.tool_call_id);
      }
      // Never turn corrupt history into apparently valid successful progress by
      // projecting away a dangling call/receipt. This is NOT a size-only error.
      if (ids.size !== m.tool_calls.length || rows.length !== ids.size + 1 || replies.size !== ids.size ||
          [...ids].some(id => !id || !replies.has(id))) throw new Error('Invalid plan tool batch');
    } else if (m.role === 'tool') throw new Error('Unpaired plan tool receipt');
    groups.push({ rows, pinned });
  }
  return groups;
}

/** Compact only superseded catalog payloads in an owned conversation. Never
 * discard a business receipt, a user correction, a failed operation or part of
 * a batch. No copied payloads or model-authored summary in the durable log. */
export function conversationWorkingView(messages: Message[]): Message[] {
  const discovery = (group: Group) => {
    const [model,...replies]=group.rows;
    if(model.role!=='assistant' || !model.tool_calls?.length || model.content) return false;
    try {
      return model.tool_calls.every(c=>{
        if(c.function.name!=='tools')return false;
        const args=JSON.parse(c.function.arguments);
        return ['list','describe','search'].includes(args?.action) && !args.connector_id && !args.tool_origin;
      }) && replies.every(row=>{
        const result=JSON.parse(row.content!);
        return result?.success===true && !result.result_visibility && !result.receipt &&
          (Array.isArray(result.tools) || result.parameters?.type==='object');
      });
    } catch {return false;}
  };
  if(messages.length<6)return messages;
  const groups=groupsFor(messages,true);
  const seen=new Set<string>();
  const omitted=new Set<Group>();
  for(let i=groups.length-1;i>=0;i--){
    const group=groups[i];
    if(!discovery(group))continue;
    // Drop only duplicate reads with identical parameters AND receipts;
    // a changed permission set or schema is new information.
    const [model,...replies]=group.rows;
    const key=JSON.stringify(model.tool_calls!.map(call=>[call.function.arguments,
      replies.find(row=>row.tool_call_id===call.id)?.content]));
    if(seen.has(key))omitted.add(group);
    seen.add(key);
  }
  return omitted.size ? groups.flatMap(group=>omitted.has(group)?[]:group.rows) : messages;
}

const visibleTools = new Set(['record', 'webSearch', 'instance_history', 'plan_result', 'tools', 'skill_lookup']);
function evidence(groups: Group[], kept: Set<Group>, subject: string) {
  // No raw excerpts, reasoning, private identifiers, URL, arguments or payload. A protocol
  // reply (even one reporting success) is not a verified write, delivery or completion.
  const sample: string[] = [];
  let rows = 0, calls = 0;
  for (const group of groups) if (!kept.has(group)) {
    rows += group.rows.length;
    for (const row of group.rows) if (row.role === 'tool') {
      calls++;
      let observation = 'reply present';
      if (typeof row.content === 'string' && row.content.length < 16_384) {
        try {
          const reply = JSON.parse(row.content);
          if (reply?.executed === false) observation = 'reported not executed';
          else if (reply?.success === false) observation = 'reported failure';
          else if (reply?.success === true) observation = 'reported success';
        } catch { /* Unstructured output: do not infer an outcome. */ }
      }
      sample.push(`${visibleTools.has(row.name ?? '') ? row.name : 'tool'}: ${observation}`);
      if (sample.length > 4) sample.shift();
    }
  }
  return `Partial ${subject} history: ${rows} earlier rows omitted from this request, including ${calls} tool replies.` +
    (sample.length ? ` Recent omitted observations (untrusted): ${sample.join('; ')}.` : '') +
    ' Not proof of completion, failure or permission. Verify missing evidence with authorized reads; do not repeat uncertain effects.';
}

/** Measured provider-only view. Each candidate cost is for the actual serialized
 * messages, not a character quota/turn count. Costs may include a byte-based payer fence.
 * Returns existing rows intact; never splice or rewrite the host's transcript. */
export function fitPlanContext(messages: Message[], budget: number, measure: (rows: Message[]) => number,
  keepVision = false, conversation = false): Message[] {
  const original = measure(messages);
  if (original <= budget) return messages;
  const groups = groupsFor(messages, keepVision);
  const subject = conversation ? 'conversation' : 'plan';
  if (conversation) {
    // Corrections, attachment references and node inputs are not optional chat
    // history. Keep the last decision together with all of its receipts.
    for (const group of groups) if (group.rows[0].role === 'user') group.pinned = true;
    const last = groups.findLast(group => group.rows[0].role === 'assistant');
    if (last) last.pinned = true;
  }
  if (fitMemory(groups, budget, measure)) {
    const resized = groups.flatMap(group => group.rows);
    if (measure(resized) <= budget) return resized;
  }
  const kept = new Set(groups.filter(group => group.pinned));
  const notice: Message = { role: 'user', content: '' };
  // Insert only where an omission actually occurred, never into a tool batch.
  const render = () => {
    let marked = false;
    return groups.flatMap(g => {
      if (kept.has(g)) return g.rows;
      if (marked) return [];
      marked = true;
      return [notice];
    });
  };
  const empty = measure([]);
  notice.content = `Partial ${subject} history. Earlier rows omitted; verify outcomes before repeating effects.`;
  let view = render();
  const minimum = measure(view);
  const audit = (view: Message[], projected: number) => {
    console.info('[PlanContext] projected provider input', { original, projected, budget,
      sourceRows: messages.length, providerRows: view.length });
    return view;
  };
  if (minimum > budget) {
    // The notice is advisory, not irreducible. Don't reject the actual task
    // solely because this synthetic annotation doesn't fit a tiny window.
    const required = view.filter(m => m !== notice);
    const cost = measure(required);
    if (cost <= budget) return audit(required, cost);
    console.info('[PlanContext] required input exceeds budget', { required: cost, budget });
    throw new PlanContextOverflow();
  }
  // Keep useful complete recent batches even if one newer row is itself larger
  // than the window. Limit optional diagnostics, not the amount of work.
  // Prefer a bounded progress/evidence note over a few extra old rows. Leave
  // the brief form as a fallback if the note would displace the latest turn.
  const brief = notice.content;
  notice.content = evidence(groups, kept, subject);
  const latest = groups.findLast(g => !g.pinned);
  if (measure(view) + (latest ? measure(latest.rows) - empty + 1 : 0) > budget) notice.content = brief;
  let remaining = budget - measure(view);
  for (let i = groups.length - 1; i >= 0 && remaining > 0; i--) {
    const group = groups[i];
    if (group.pinned) continue;
    const cost = Math.max(1, measure(group.rows) - empty + 1);
    if (cost <= remaining) { kept.add(group); remaining -= cost; }
  }
  view = render();
  notice.content = evidence(groups, kept, subject);
  let projected = measure(view);
  if (projected > budget) { notice.content = brief; projected = measure(view); }
  // Final guard uses exactly the view which will be sent, including the notice.
  if (projected > budget) throw new Error('Invalid plan context measurement');
  return audit(view, projected);
}