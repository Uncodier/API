import type { ZodType } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

/** Discovery returns data across a workflow boundary, never a live parser. */
export function publicInputSchema(parameters: Record<string, unknown> | ZodType<unknown> | undefined) {
  // JSON Schema may contain custom keywords; `_def` by itself is not proof of
  // a live Zod parser. Convert actual parsers without changing call validation.
  if (parameters && '_def' in parameters && typeof parameters.safeParse === 'function') {
    return zodToJsonSchema(parameters as ZodType<unknown>, { target: 'jsonSchema7', $refStrategy: 'none' });
  }
  return parameters ?? { type: 'object', properties: {} };
}