import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';

const text = z.string().trim().min(1).max(120);
const job = z.object({
  action: z.literal('create_draft'), title: text, department: text, location: text,
  branch: text.describe('Exact active branch name.'), capacity: z.number().int().min(1).max(500),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/).refine(v => !['apply', 'talent', 'privacy'].includes(v)),
  description: z.string().trim().min(1).max(4000),
}).strict();
const contract = z.object({
  action: z.literal('create_draft'), quotation_id: z.string().uuid().toLowerCase(),
  template: text.describe('Exact approved commercial template title. Includes all linked clauses.'),
}).strict();
const confirm = z.object({ action: z.literal('create_draft'), apply: z.literal(true) }).strict();
const schemas = { hr_jobs: job, sales_contract_draft: contract };
type Name = keyof typeof schemas;
export type DraftInput = z.infer<typeof job | typeof contract | typeof confirm>;
export const draftsEnabled = () => process.env.ASSISTANT_DRAFT_WRITES_ENABLED === 'true';

/** Preserve the read-only catalog until the delegated draft migration is enabled. */
export function withDraft(tool: RoutedTool, name: Name, enabled: () => boolean,
  dispatch: (input: DraftInput) => Promise<unknown>): RoutedTool {
  if (!draftsEnabled()) return tool;
  const schema = schemas[name];
  const shape = zodToJsonSchema(schema, { $refStrategy: 'none' });
  const { properties, oneOf, ...base } = tool.parameters;
  const object = 'properties' in shape ? shape.properties : {};
  const readShapes = oneOf ?? [tool.parameters];
  const unavailable = { success: false, automatic_retry: false, error: 'Draft not verified. Check the private workspace before retrying.' };
  return {
    ...tool, effect: 'write',
    description: `create_draft: ${name === 'hr_jobs' ? 'prepare an unpublished vacancy from public job copy' : 'prepare a private draft from an accepted quote and approved template'}. Preview first. Show confirmation_message verbatim. Only after a new exact user reply call create_draft with only action and apply=true within 10 minutes. Never publishes or sends. ${tool.description}`,
    parameters: { ...base, properties: { ...properties, ...object, apply: { type: 'boolean' },
      action: { type: 'string', enum: [...properties.action.enum, 'create_draft'] } },
      oneOf: [...readShapes, shape, zodToJsonSchema(confirm, { $refStrategy: 'none' })] },
    async execute(raw) {
      if (raw?.action !== 'create_draft') return tool.execute(raw);
      const input = (raw.apply === true ? confirm : schema).safeParse(raw);
      if (!input.success || !enabled() || !draftsEnabled()) return { success: false, executed: false, error: 'Invalid or disabled draft action.' };
      try {
        const result = await dispatch(input.data);
        if (!('apply' in input.data)) {
          const preview = z.object({ nonce: z.string().uuid() }).strict().parse(result);
          return { success: true, saved: false, confirmation_message: `Confirm draft ${name}: ${preview.nonce}` };
        }
        if (name === 'hr_jobs') {
          z.object({ saved: z.literal(true) }).strict().parse(result);
          return { success: true, saved: true, published: false, path: '/hr/jobs' };
        }
        const saved = z.object({ id: z.string().uuid(), revision: z.literal(1) }).strict().parse(result);
        return { success: true, ...saved, saved: true, sent: false, path: `/contracts/${saved.id}` };
      } catch (error) {
        if (error instanceof Error && error.name === 'RecoveryError') throw error;
        return unavailable;
      }
    },
  };
}