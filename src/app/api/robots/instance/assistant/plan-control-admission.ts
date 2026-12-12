import { z } from 'zod';

// The Robots composer sends these empty collections even for a plain text Ask.
// Do not let attached records, external context or an arbitrary prompt acquire
// unattended plan authority merely by accompanying a signed-in request.
const empty = z.tuple([]).optional();
const selections = z.object({ leads: empty, contents: empty, requirements: empty,
  tasks: empty, campaigns: empty, quotations: empty, deals: empty, records: empty }).strict();
const plainContext = selections.extend({ recordContextOmittedIds: empty,
  mediaType: z.literal('text').optional(), output_type: z.literal('text').optional(),
  parameters: z.object({}).strict().optional(), selected_context: selections.optional() }).strict();

export function isPlainPlanControlContext(context: string | undefined) {
  if (context === undefined) return true;
  if (context.length > 4096) return false;
  try { return plainContext.safeParse(JSON.parse(context)).success; }
  catch { return false; }
}