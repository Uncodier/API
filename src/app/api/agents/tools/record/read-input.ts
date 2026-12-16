import { z } from 'zod';

export const recordReadBounds = { query: 2000, limit: 100, offset: 2_147_483_647 } as const;
const text = z.string().trim().min(1);
const filters = {
  category_id: z.string().uuid().optional(), category_name: text.max(512).optional(),
  record_id: z.string().uuid().optional(), status: text.max(256).optional(), title: text.max(2000).optional(),
  // Preserve JSON field names for the database's containment test. In particular
  // do not parse arbitrary field keys with an object schema that strips keys.
  data_filter: z.custom<Record<string, unknown>>(v => v !== null && typeof v === 'object' && !Array.isArray(v)
    && [Object.prototype, null].includes(Object.getPrototypeOf(v))).optional(),
  limit: z.number().int().min(1).max(recordReadBounds.limit).optional(),
  offset: z.number().int().min(0).max(recordReadBounds.offset).default(0),
  thought_process: z.string().optional(), // Transport metadata; never sent to the database.
};

export const recordReadInput = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list'), ...filters }).strict(),
  z.object({ action: z.literal('search'), query: text.max(recordReadBounds.query), ...filters }).strict(),
]);

export function invalidRecordArguments(error: string) {
  return { success: false, code: 'INVALID_TOOL_ARGUMENTS', executed: false, effectStarted: false,
    recovery: { action: 'fix_arguments', message: error }, error };
}