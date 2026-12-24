import { isBoundSupabaseProject } from './supabase-table-policy';
import { ConnectorError, type Connector } from './types';

// Only the wire validator is shared with private continuations. Do not load
// this historical report projection or its catalogue from the direct runtime.
export { SUPABASE_CATALOG_SLUG } from './provider-report-action';
export { REPORT_SCOPE, assertReportContract, assertScopedInputContract } from './provider-read-contract';

export const DEFAULT_REPORT_LIMIT = 10;
export const MAX_REPORT_LIMIT = 25;
export function reportModelSchema() {
  return { type: 'object', additionalProperties: false, properties: {
    view: { type: 'string', minLength: 1, maxLength: 48, description: 'Omit to list published reports. To read one, supply its exact lowercase report name from that list.' },
    after: { type: 'string', minLength: 1, maxLength: 48, description: 'When listing report names only, pass next_after from the previous page. Omit on the first page.' },
    limit: { type: 'integer', minimum: 1, maximum: MAX_REPORT_LIMIT, default: DEFAULT_REPORT_LIMIT,
      description: 'Maximum report names or rows to return. This is a bounded sample, not a complete inventory.' },
  } };
}

// Shared by the SQL inventory predicate and the model-input/output validator (portable POSIX/JS syntax).
export const REPORT_NAME_SHAPE = '^[a-z][a-z0-9_]{0,47}$';
export const REPORT_NAME_EXCLUSIONS = '^pg_|__|sbp_|sb_secret_|sk_live|gh[pousr]_|password|credential|secret|api_?key|token|authorization|constructor|prototype|[a-z0-9]{24,}';
const nameShape = new RegExp(REPORT_NAME_SHAPE);
const excluded = new RegExp(REPORT_NAME_EXCLUSIONS);
export function reportViewId(v: unknown): v is string {
  return typeof v === 'string' && nameShape.test(v) && !/[^a-z0-9_]/.test(v) && !excluded.test(v);
}

export function reportRequest(args: Record<string, unknown>) {
  const view = Object.hasOwn(args, 'view') ? args.view : undefined;
  const after = Object.hasOwn(args, 'after') ? args.after : undefined;
  const limit = Object.hasOwn(args, 'limit') ? args.limit : DEFAULT_REPORT_LIMIT;
  if (Object.keys(args).some(k => !['view', 'limit', 'after'].includes(k)) ||
    (Object.hasOwn(args, 'after') && (view !== undefined || !reportViewId(after))) ||
    (Object.hasOwn(args, 'view') && !reportViewId(view)) || typeof limit !== 'number' ||
    !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_REPORT_LIMIT) {
    throw new ConnectorError('INVALID_TOOL_ARGUMENTS', 'List reports with an optional next_after value as after, or read one exact view. Use a limit between 1 and 25.', 400);
  }
  return { view: view as string | undefined, after: after as string | undefined, limit };
}

export function reportBinding(connector: Connector) {
  const site = connector.site_id;
  if (!isBoundSupabaseProject(connector) || typeof site !== 'string' || site.length !== 36 ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(site)) {
    throw new ConnectorError('CONNECTOR_PROJECT_UNBOUND', 'Bind this site to its verified Supabase project before using published reports.', 409);
  }
  return { profile: 'postgres-owned-label-value-view-v2', ref: connector.supabase_project_ref!, schema: `makinari_reports_${site.replace(/-/g, '')}` };
}