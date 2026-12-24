import { z } from 'zod';
import type { CatalogReadMetadata } from './catalog-read-metadata';
import { unsupportedAction, unsupportedSchema, unsupportedScopes } from './provider-read-errors';

// https://docs.composio.dev/toolkits/supabase — not the SQL, PostgREST or service-role tools.
import { SUPABASE_CATALOG_SLUG } from './provider-report-action';
export const REPORT_SCOPE = 'database_read';
const version = '20261116_00';
const tags = ['important', 'readOnlyHint', 'openWorldHint', 'Database'];
const annotations = { title: z.string().optional(), description: z.string().optional() };
const ref = z.object({ ...annotations, type: z.literal('string'), pattern: z.enum(['^[a-z]+$', '^[a-z]{20}$']).optional(),
  minLength: z.literal(20).optional(), maxLength: z.literal(20).optional(), examples: z.array(z.string().length(20).regex(/^[a-z]{20}$/)).optional() }).strict();
const stringSchema = z.object({ ...annotations, type: z.literal('string') }).strict();
const querySchema = stringSchema.extend({ minLength: z.literal(1).optional(), examples: z.array(z.string().max(4096)).max(20).optional() }).strict();
const nil = z.object({ type: z.literal('null') }).strict();
// Validate documented primitive alternatives without exposing this field to the caller.
// We generate every bind parameter on the server as a string; arbitrary nested schema is not allowed.
const primitive = z.object({ type:z.enum(['string','integer','number','boolean','null']) }).strict();
const parameterItems = z.object({ anyOf:z.array(primitive).min(1).max(5).refine(list =>
  list.some(item=>item.type==='string') && new Set(list.map(item=>item.type)).size===list.length) }).strict();
const sample = z.union([z.string().max(1024),z.number(),z.boolean(),z.null()]);
const arraySchema = z.object({ ...annotations, type: z.literal('array'),
  examples:z.array(z.union([z.null(),z.array(sample).max(20)])).max(20).optional(),
  items: z.union([z.object({}).strict(), stringSchema, parameterItems]) }).strict();
const parameters = z.union([arraySchema, z.object({ ...annotations, default: z.null().optional(),
  anyOf: z.union([z.tuple([arraySchema, nil]), z.tuple([nil, arraySchema])]) }).strict()]);
const providerInput = z.object({ ...annotations, type: z.literal('object'), additionalProperties: z.literal(false).optional(),
  properties: z.object({ ref, query: querySchema, parameters }).strict(),
  required: z.union([z.tuple([z.literal('ref'), z.literal('query')]), z.tuple([z.literal('query'), z.literal('ref')])]),
}).strict();

export function assertReportContract(tool: CatalogReadMetadata) {
  if (tool.slug !== SUPABASE_CATALOG_SLUG || tool.toolkit.slug !== 'supabase' || tool.version !== version ||
    tool.no_auth !== false || tool.is_deprecated !== false || tool.deprecated?.is_deprecated ||
    !Array.isArray(tool.tags) || tool.tags.length !== tags.length || !tags.every(tag => (tool.tags as unknown[]).includes(tag))) unsupportedAction();
  if (tool.scope_requirements !== null || tool.scopes.length !== 1 || tool.scopes[0] !== REPORT_SCOPE) unsupportedScopes();
  assertScopedInputContract(tool.input_parameters);
}

/** Validate the actual wire input, independent of the account's OAuth metadata. */
export function assertScopedInputContract(input:unknown) {
  if (!providerInput.safeParse(input).success) unsupportedSchema();
}
