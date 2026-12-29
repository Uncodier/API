import type { RequestOperation, RoutedTool } from './assistantProtocol';
import mapping from './tool-screen-map.json' with { type: 'json' };

/** Host-owned execution schema when the published provider schema omits supported wire forms. */
export const NATIVE_ARGUMENT_SCHEMA = Symbol.for('makinari.native-argument-schema');

export function injectThoughtProcess(tool: RoutedTool): RoutedTool {
  if (!tool.parameters?.properties || Object.hasOwn(tool.parameters.properties, 'thought_process')) return tool;
  return {
    ...tool,
    parameters: {
      ...tool.parameters,
      properties: {
        ...tool.parameters.properties,
        thought_process: {
          type: 'string',
          description: 'Optional: a brief public purpose for the call. Omit if unnecessary; do not include private reasoning.',
        },
      },
    },
  };
}

/** Direct, host-scoped capabilities. deliver_file is a separate on-demand facade. */
export const DIRECT_CLOUD_FILE_TOOLS: ReadonlySet<string> = new Set([
  'prepare_cloud_image', 'inspect_cloud_file', 'list_cloud_files', 'read_cloud_file', 'write_cloud_file',
]);

/**
 * Canonical always-on set (minimal).
 *
 * Shared by orchestrator and executors so behaviour is consistent.
 */
export const DEFAULT_ALWAYS_ON_TOOL_NAMES: ReadonlySet<string> = new Set([
  // Host-bound requirement capabilities share the same routing/permission guards.
  'read_files', 'list_files', 'search', 'apply_patch', 'exec', 'process_status', 'process_stop',
  ...DIRECT_CLOUD_FILE_TOOLS,
  'tracking_install', 'source_archive', 'deployment_trigger', 'deployment_status',
  'deployment_create', 'deployment_environment_sync', 'platform_key_provision',
  'capability_manifest', 'requirement_context', 'requirement_progress', 'requirement_plan',
  'finish_task', 'read_session_history', 'read_result_artifact', 'verify_record_updates',
  // sandbox surface — every agent uses these every turn
  'webSearch',
  'skill_lookup',
  'external_skill_lookup',
  'sandbox_run_command',
  'sandbox_read_file',
  'sandbox_list_files',
  'sandbox_write_file',
  'sandbox_push_checkpoint',
  'sandbox_restore_checkpoint',
  'sandbox_read_logs',
  // QA sandbox tools (names from getQaSandboxTools — we keep any whose name starts with sandbox_ or qa_)
  // They are added dynamically below via the isAlwaysOn() helper if needed.

  // plan + requirement surface — the contract between agents and the workflow
  'instance_plan',
  'requirement_status',
  'requirement_backlog',
  'requirements',
  'plan_result',
  'harness_inspect',
  'harness_events',
  'harness_reference',
  'harness_source',
  'harness_decide',
  'request_technical_support',
  
  // direct ui feedback surface
  'show_artifact',
]);

/**
 * More permissive check used by the partition helper: treats every tool whose
 * name starts with `sandbox_` or `qa_` as always-on, in addition to the
 * explicit set above. This future-proofs QA/sandbox tool additions without
 * having to update the constant each time.
 */
export function isAlwaysOnToolName(name: string): boolean {
  if (DEFAULT_ALWAYS_ON_TOOL_NAMES.has(name)) return true;
  if (name === 'webSearch') return true;
  if (name.startsWith('sandbox_')) return true;
  if (name.startsWith('qa_')) return true;
  return false;
}

// Binding is an additional prerequisite, never an exemption from site/screen access.
const bindings = new Map<string, { binding: string; hosts?: string[]; readOnly?: boolean }>();
for (const [name, rule] of Object.entries(mapping.tools)) {
  if ('binding' in rule) bindings.set(name, rule);
}
export const screenToolNames: ReadonlySet<string> = new Set(bindings.keys());
export function toolBinding(name: string) { return bindings.get(name)?.binding; }
export function isBoundRead(name: string) { return bindings.get(name)?.readOnly === true; }

export type ToolRequest = {
  trash?: import('../record/assistantProtocol').RecordTrash;
  hr?: { dispatch: import('@/lib/hr/transport').HrDispatch; beforeOnboard?: () => Promise<void> };
  recruitment?: import('@/lib/hr/recruitment').RecruitmentDispatch;
  adapter?: import('@/lib/tools/resource-binding').ResourceRegistration;
  salesContracts?: import('@/lib/sales-contracts/tools').SalesContractDispatch;
  siteId: string; userId: string; instanceId: string; actionId: string;
  inspect(): Promise<RoutedTool[]>;
  restricted(): boolean;
};

/** For resources whose operations or schemas change within a batch. Only server
 * factories construct these; a serialized or custom tool cannot supply a binding. */
export class BoundToolSet {
  readonly siteId: string;
  readonly userId: string;
  constructor(
    readonly binding: string,
    scope: { siteId: string; userId: string },
    readonly inspect: () => Promise<RoutedTool[]>,
    readonly local?: {
      restricted(): boolean;
      operation(name: string): Exclude<RequestOperation, 'independent-read' | 'independent-write'>;
    },
  ) {
    this.siteId = scope.siteId;
    this.userId = scope.userId;
    if (local) Object.freeze(local);
    Object.freeze(this);
  }
}

/** Validate the host action before linking its scoped handlers to the shared router. */
export function bindRequestTools(scope:{siteId:string;userId:string;instanceId:string;actionId?:string},request:ToolRequest) {
  const {adapter}=request;
  if(!adapter || !scope.actionId || scope.siteId!==request.siteId || scope.userId!==request.userId ||
    scope.instanceId!==request.instanceId || scope.actionId!==request.actionId)return [];
  return [new BoundToolSet(adapter.binding,scope,request.inspect,{restricted:request.restricted,operation:adapter.operation})];
}

/** Static upper bound for the legacy isolated screen routes only. */
export function matchesScreenHost(name: string, screen: string): boolean {
  return bindings.get(name)?.hosts?.includes(screen) === true;
}

/** A private catalog must not advertise unrelated tools or a model-selectable host. */
export function routerContract(schemaGuidance: string, host?: string, platformMap = '') {
  const description = host ? [
    'Discover and call the authorized operations for this request. Use list for all names or search for a literal keyword. Both return summaries only.',
    schemaGuidance,
    'Choose each operation yourself and use its result in this conversation. Recheck the current schema after a state change. Never replay an uncertain effect.',
  ].join('\n') : [
    'Discover and invoke specialized tools (media, messaging, CRM, commerce, social, content, infra, research, ui) without every schema being loaded upfront.',
    '',
    schemaGuidance,
    'Unknown tool: use action="search" with an intent query or action="list" to browse permitted names by category. Discovery does not execute a tool.',
    'On fix_arguments with executed=false and effectStarted=false, correct the call in the same scope and continue. automatic_retry=false means do not replay unchanged, not that access was denied. If the outcome is uncertain, verify it before any new call.',
    '',
    'Core planning, sandbox, requirement and skill tools are NOT routed here. Call them only if present in the direct tool list.',
  ].join('\n');

  const actions = ['list', 'search', 'describe', 'call', ...(platformMap ? ['explore'] : [])];
  return {
    name: 'tools',
    description: description + platformMap,
    argumentPolicy: { publicEnums: { 'arguments.action': actions } },
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...actions],
          description: 'Native tools: search/list for an unknown name; describe a known name with a missing or partial schema; call with a complete schema.' +
            (platformMap ? ' Use explore with either screen or query for related native tools and UI topics, not for provider accounts.' : ''),
        },
        name: {
          type: 'string',
          description: 'Tool name (required for "describe" and "call").',
        },
        query: {
          type: 'string',
          description: 'Natural language query (required for "search"). Describe what you want to achieve.',
        },
        // NOTE: Typed as a JSON-encoded string instead of `type: "object"`.
        // Reason: Gemini's OpenAI-compat function declarations reject objects
        // without explicit `properties` and reject `additionalProperties: true`,
        // which is incompatible with a generic "pass anything" router argument.
        // Other MCP-style routers solve this the same way. We JSON.parse it in
        // `execute()` (with a fallback to a raw object for OpenAI/Azure callers
        // that may still pass an inline object).
        args: {
          type: 'string',
          description: host ? 'JSON-encoded arguments matching the currently described operation. Do not pass credentials, site or user IDs.' :
            'JSON-encoded object with the arguments to pass to the underlying tool (required for "call"). Example: "{\\"prompt\\":\\"hello\\"}". Use "describe" first if unsure of the schema.',
        },
        ...(!host && { screen: {
          type: 'string',
          description: 'Optional exact workspace screen key for native list/search results. A relevance filter only; it does not select a host, filter connector results, or authorize a call.',
        } }),
        category: {
          type: 'string',
          description: host ? 'Optional list/search category: content or ui. Omit to see all permitted operations.' :
            'Optional. Filter the "list" action by category (e.g. "media", "messaging", "crm", "commerce", "social", "content", "infra", "research", "ui").',
        },
      },
      required: ['action'],
    },
  };
}
