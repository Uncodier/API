import { z } from 'zod';

const schema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('cancelled') }).strict(),
  z.object({ status: z.literal('completed'), summary: z.string().trim().min(1).max(16000) }).strict(),
  z.object({ status: z.literal('failed'), summary: z.string().trim().min(1).max(16000) }).strict(),
  z.object({ status: z.literal('paused'), summary: z.string().trim().min(1).max(16000) }).strict(),
  z.object({ status: z.literal('needs_input'), question: z.string().trim().min(1).max(4000) }).strict(),
]);
export type AssistantStepResult = z.infer<typeof schema>;

/** Host-owned terminal intent. No quality score, inferred recipe or external effects. */
export function createAssistantStepResult(allowCancel = false) {
  let result: AssistantStepResult | undefined;
  const tool = {
    name: 'plan_result',
    description: 'Report the assigned step: completed with the deliverable, failed to record a failed attempt for your next turn, paused to stop with an honest partial/unable summary, or needs_input with an essential question. Only completed advances the plan.' +
      (allowCancel ? ' Before any operation, if the plan cannot be performed, you may request cancelled alone. Send no summary or other tool calls. Only the host may confirm it.' : ''),
    parameters: { type: 'object', properties: {
      status: { type: 'string', enum: ['completed', 'failed', 'paused', 'needs_input', ...(allowCancel ? ['cancelled'] : [])] },
      summary: { type: 'string', description: 'Required for completed, failed or paused; omit for needs_input.' },
      question: { type: 'string', description: 'Required only for needs_input.' },
    }, required: ['status'], additionalProperties: false },
    execute: async (input: unknown) => {
      // The shared executor may attach narration; it is not part of the result.
      const args = input && typeof input === 'object' && !Array.isArray(input)
        ? Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'thought_process')) : input;
      // Never spool rejected free-form cancellation arguments into a resumable
      // public checkpoint. This is intent only, not an effect/DB receipt.
      const parsed = schema.safeParse(allowCancel && (args as any)?.status === 'cancelled' ? { status:'cancelled' } : args);
      if (!parsed.success || (parsed.data.status === 'cancelled' && !allowCancel)) return { success: false, executed: false, error: {
        code: 'INVALID_STEP_RESULT', message: 'Provide status and either summary for completed/failed or question for needs_input.', effectStarted: false,
      } };
      if (result) return { success: false, executed: false, error: {
        code: 'STEP_RESULT_ALREADY_REPORTED', message: 'A result for this turn was already reported.', effectStarted: false,
      } };
      result = parsed.data;
      // This is a receipt for recording the report, not the outcome of the task.
      return { success: true, accepted: true, reported_status: result.status };
    },
  };
  return { tool, getResult: () => result ? { ...result } : undefined };
}