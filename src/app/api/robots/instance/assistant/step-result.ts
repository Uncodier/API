import { z } from 'zod';

const schema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('completed'), summary: z.string().trim().min(1).max(16000) }).strict(),
  z.object({ status: z.literal('failed'), summary: z.string().trim().min(1).max(16000) }).strict(),
  z.object({ status: z.literal('paused'), summary: z.string().trim().min(1).max(16000) }).strict(),
  z.object({ status: z.literal('cancelled'), summary: z.string().trim().min(1).max(16000) }).strict(),
  z.object({ status: z.literal('needs_input'), question: z.string().trim().min(1).max(4000) }).strict(),
]);
export type AssistantStepResult = z.infer<typeof schema>;

/** Host-owned terminal intent. No quality score, inferred recipe or external effects. */
export function createAssistantStepResult() {
  let result: AssistantStepResult | undefined;
  const tool = {
    name: 'plan_result',
    description: 'Report the assigned step. completed: deliver the result that meets the criteria. paused or failed: save observations for your next inference, not a request for the user to resume. needs_input: ask for indispensable user input. cancelled: request terminal cancellation of this plan only if its objective is unreachable within the authorized scope; explain the evidence and why no viable approach remains. Only completed advances.',
    parameters: { type: 'object', properties: {
      status: { type: 'string', enum: ['completed', 'failed', 'paused', 'needs_input', 'cancelled'] },
      summary: { type: 'string', description: 'Required except for needs_input. Include the deliverable, partial observations, or the reason the plan cannot be achieved.' },
      question: { type: 'string', description: 'Required only for needs_input.' },
    }, required: ['status'], additionalProperties: false },
    execute: async (input: unknown) => {
      // The shared executor may attach narration; it is not part of the result.
      const args = input && typeof input === 'object' && !Array.isArray(input)
        ? Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'thought_process')) : input;
      const parsed = schema.safeParse(args);
      if (!parsed.success) return { success: false, executed: false, error: {
        code: 'INVALID_STEP_RESULT', message: 'Provide status and a nonempty summary, or only a question for needs_input alongside its status.', effectStarted: false,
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