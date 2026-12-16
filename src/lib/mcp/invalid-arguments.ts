import {
  acceptedArgumentConstraints,
  argumentFailure,
  findToolArgumentIssue,
  schemaFieldPath,
  type ToolArgumentIssue,
} from '@/lib/tools/argument-contract';

/** Additional top-level checks enforced by the direct plain-JSON dispatcher. */
export type DirectArgumentOverride = { rule: 'extra' } | { rule: 'required'; field: string };

type Options = {
  override?: DirectArgumentOverride;
  /** Reviewed public literals for this tool, keyed by exact argument path. Never derive from request/catalog data. */
  publicEnums?: Readonly<Record<string, readonly string[]>>;
};

const contract: ToolArgumentIssue = { path: 'arguments', rule: 'contract' };

function directIssue(schema: unknown, args: unknown, override?: DirectArgumentOverride): ToolArgumentIssue {
  if (!override) return findToolArgumentIssue(schema, args) ?? contract;
  if (override.rule === 'extra') return { path: 'arguments', rule: 'extra' }; // Never accept an unknown key for the path.
  const required = schema && typeof schema === 'object' && 'required' in schema && Object.hasOwn(schema, 'required')
    ? schema.required : undefined;
  return Array.isArray(required) && required.includes(override.field)
    ? { path: schemaFieldPath('arguments', override.field), rule: 'required' } : contract;
}

/** Render a known pre-dispatch rejection. This diagnostic does not validate, coerce, or authorize tool calls. */
export function invalidArgumentsResult(schema: unknown, args: unknown, options: Options = {}) {
  const issue = directIssue(schema, args, options.override);
  const failure = argumentFailure(issue);
  const structuredContent = {
    ...failure,
    accepted: acceptedArgumentConstraints(schema, issue, options.publicEnums),
    recovery: {
      ...failure.recovery,
      message: `${failure.recovery.message} Call tools/list and inspect this tool's inputSchema for its full contract.`,
      lookup: { method: 'tools/list', field: 'inputSchema' },
    },
  };
  return { isError: true as const, structuredContent, content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }] };
}