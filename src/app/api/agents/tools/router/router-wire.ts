import type { RoutedTool } from './assistantProtocol';
import { acceptedArgumentConstraints, argumentFailure, findToolArgumentIssue, withActionRequirements, type ToolArgumentIssue } from '@/lib/tools/argument-contract';
import { publicInputSchema } from '@/lib/tools/public-input-schema';
import { NATIVE_ARGUMENT_SCHEMA, screenToolNames } from './tool-routing-policy';

export function shortDescription(desc: string | undefined, max = 180): string {
  if (!desc) return '';
  const firstLine = desc.split('\n')[0]!.trim();
  return firstLine.length > max ? firstLine.slice(0, max - 1).trimEnd() + '…' : firstLine;
}

const isObject = (input: unknown): input is Record<string, unknown> =>
  input !== null && typeof input === 'object' && !Array.isArray(input);

// Don't turn an absent tool definition into a published zero-argument schema.
export function publishedParameters(tool: RoutedTool) {
  return isObject(tool.parameters) ? withActionRequirements(publicInputSchema(tool.parameters), tool.requiredByAction) : undefined;
}

export const summaryHint = 'For a native tool name without its full parameters, use action="describe" by name. No search is needed.';
export const searchHint = 'For a matching native tool with its full parameters visible, use action="call" without another search or describe. If the schema is missing or partial, describe by name instead.';

/** Null/empty/omitted direct arguments historically mean a no-argument call. */
export function parseCallArgs(raw: unknown): Record<string, unknown> | null {
  if (raw == null || (typeof raw === 'string' && !raw.trim())) return {};
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); }
    catch { return null; }
  }
  return isObject(raw) ? raw : null;
}

// executeTools can attach site_id/command_id; like thought_process and the screen
// relevance hint, these are envelope metadata, never record filters or authority.
export const recordReadEnvelopeKeys = new Set(['action', 'name', 'args', 'thought_process', 'screen', 'site_id', 'command_id']);

export function misplacedRecordFilterFailure() {
  const failure = argumentFailure({ path: 'arguments', rule: 'extra' });
  const message = 'Put record filters inside the JSON args object, alongside the record action. Use category_name or category_id for a category, and query only with search. Do not drop the requested filters.';
  return { ...failure, name: 'record', error: message, recovery: { ...failure.recovery, message } };
}

/** Run after scope admission, against the effective native contract, not router decorations.
 * Some native tools accept both structured and string wire forms; leave those specific type
 * mismatches to the implementation. Validation does not coerce or strip handler arguments.
 */
export function nativeArgumentIssue(tool: RoutedTool, args: unknown, strictPaths?: readonly string[]): ToolArgumentIssue | null {
  const schema = tool[NATIVE_ARGUMENT_SCHEMA] ?? tool.parameters;
  const screen = screenToolNames.has(tool.name);
  if (!screen && isObject(args) && Object.hasOwn(args, 'thought_process') && !tool.parameters?.properties?.thought_process) {
    const { thought_process: _metadata, ...input } = args;
    args = input;
  }
  // Screen arguments are already decoded. Never relax their types for legacy string wire forms.
  const options = { allowNativeWireCompatibility: !screen, strictPaths };
  const issue = findToolArgumentIssue(screen && isObject(schema) ? publicInputSchema(schema) : schema, args, options);
  if (issue || !tool.requiredByAction || schema !== tool.parameters) return issue;
  if (!isObject(args)) return null;
  const action = args.action ?? tool.parameters.properties?.action?.default;
  if (typeof action !== 'string' || !Object.hasOwn(tool.requiredByAction, action) ||
      !tool.parameters.properties?.action?.enum?.includes(action)) return null;
  const rule = tool.requiredByAction[action];
  return findToolArgumentIssue(Array.isArray(rule) ? { required: rule } : rule, args, options);
}

/** Only trusted native policy can publish choices; the remaining schema is available via authorized discovery. */
export function routedArgumentFailure(tool: RoutedTool, issue: ToolArgumentIssue) {
  const failure = argumentFailure(issue);
  // Encoding errors precede scope checks; alternate execution schemas need not match the published shape.
  const schema = tool[NATIVE_ARGUMENT_SCHEMA] ?? tool.parameters;
  const accepted = issue.rule !== 'json_object' && schema === tool.parameters
    ? acceptedArgumentConstraints(schema, issue, tool.argumentPolicy?.publicEnums) : {};
  const hint = tool.name === 'record' && issue.path.endsWith('.category_id')
    ? 'Use record_category.list to find an unambiguous active category UUID in this site. Never guess an ID.'
    : `For the full parameters, use tools(action="describe", name="${tool.name}").`;
  return {
    name: tool.name, ...failure,
    ...(Object.keys(accepted).length > 0 && { accepted }),
    recovery: { ...failure.recovery, message: `${failure.recovery.message} ${hint}` },
  };
}

/** Hoist webSearch-style `{ results, answer }` so `tools` does not return only the search answer. */
export function hoistRoutedToolResult(result: unknown): { results?: unknown; answer?: unknown; citations?: unknown; sources?: unknown } {
  if (!result || typeof result !== 'object') return {};
  const outer = result as { results?: unknown; answer?: unknown; result?: unknown; citations?: unknown; sources?: unknown };
  if (Array.isArray(outer.results)) {
    return {
      results: outer.results, answer: outer.answer,
      ...(Array.isArray(outer.citations) ? { citations: outer.citations } : {}),
      ...(Array.isArray(outer.sources) ? { sources: outer.sources } : {}),
    };
  }
  const inner = outer.result;
  if (inner && typeof inner === 'object') {
    const nested = inner as { results?: unknown; answer?: unknown; citations?: unknown; sources?: unknown };
    if (Array.isArray(nested.results)) {
      return {
        results: nested.results, answer: nested.answer,
        ...(Array.isArray(nested.citations) ? { citations: nested.citations } : {}),
        ...(Array.isArray(nested.sources) ? { sources: nested.sources } : {}),
      };
    }
  }
  return {};
}
