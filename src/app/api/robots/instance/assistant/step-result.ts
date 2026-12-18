import { z } from 'zod';

const schema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('cancelled') }).strict(),
  z.object({ status: z.literal('completed'), summary: z.string().trim().min(1).max(16000) }).strict(),
  z.object({ status: z.literal('failed'), summary: z.string().trim().min(1).max(16000) }).strict(),
  z.object({ status: z.literal('paused'), summary: z.string().trim().min(1).max(16000) }).strict(),
  z.object({ status: z.literal('needs_input'), question: z.string().trim().min(1).max(4000) }).strict(),
]);
export type AssistantStepResult = z.infer<typeof schema>;

function callArgs(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return undefined; }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
}

/** Untrusted calls can stop a turn to protect its transcript, never authorize cancellation. */
export function isPlanStopCall(name: string, raw: unknown): boolean {
  const args = callArgs(raw);
  if (name === 'plan_result') return args?.status === 'cancelled';
  return name === 'tools' && args?.action === 'call' && args.name === 'plan_result' && callArgs(args.args)?.status === 'cancelled';
}

/** Host-owned terminal intent. No quality score, inferred recipe or external effects. */
export function createAssistantStepResult(allowCancel = false) {
  let result: AssistantStepResult | undefined;
  let cancelRequested = false;
  const tool = {
    name: 'plan_result',
    description: 'Report the assigned step. completed: deliver the result that meets the criteria. paused or failed: save observations for your next inference on this step, not a request for the user to resume. needs_input: ask for indispensable user input. Only completed advances.' +
      (allowCancel ? ' Before any operation, if the plan objective is unreachable within the authorized scope, you may request cancelled alone. Send no summary or other tool calls. Only the host may confirm it.' : ''),
    parameters: { type: 'object', properties: {
      status: { type: 'string', enum: ['completed', 'failed', 'paused', 'needs_input', ...(allowCancel ? ['cancelled'] : [])] },
      summary: { type: 'string', description: 'Required only for completed, failed or paused.' },
      question: { type: 'string', description: 'Required only for needs_input.' },
    }, required: ['status'], additionalProperties: false },
    execute: async (input: unknown) => {
      // The shared executor may attach narration; it is not part of the result.
      const args = input && typeof input === 'object' && !Array.isArray(input)
        ? Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'thought_process')) : input;
      // Never spool rejected free-form cancellation arguments into a resumable
      // public checkpoint. This is intent only, not an effect/DB receipt.
      if (isPlanStopCall('plan_result', input)) cancelRequested = true;
      const parsed = schema.safeParse(allowCancel && (args as any)?.status === 'cancelled' ? { status:'cancelled' } : args);
      if (!parsed.success || (parsed.data.status === 'cancelled' && !allowCancel)) return { success: false, executed: false, error: {
        code: 'INVALID_STEP_RESULT', message: 'Use an offered status. Provide a summary for completed, failed or paused, or a question for needs_input.', effectStarted: false,
      } };
      if (result) return { success: false, executed: false, error: {
        code: 'STEP_RESULT_ALREADY_REPORTED', message: 'A result for this turn was already reported.', effectStarted: false,
      } };
      result = parsed.data;
      // This is a receipt for recording the report, not the outcome of the task.
      return { success: true, accepted: true, reported_status: result.status };
    },
  };
  return { tool, getResult: () => result ? { ...result } : undefined, wasCancelRequested: () => cancelRequested };
}