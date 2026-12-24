import type { AssistantContext } from './types';
import type { AssistantExecutionBoundary } from '@/lib/services/robot-instance/assistant-execution-boundary';
import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';
import { DIRECT_CLOUD_FILE_TOOLS } from '@/app/api/agents/tools/router/tool-routing-policy';
import type { ToolRun } from '@/lib/services/tool-execution-context';

/** Process-local authority. JSON, model arguments and workflow inputs cannot forge it. */
export interface RequirementAssistantHost {
  assertActive(): Promise<void>;
  boundary: AssistantExecutionBoundary;
  tools: any[];
  environment?: 'cloud' | 'workspace';
  toolRun?: ToolRun;
  refreshContext(): Promise<string>;
}
const hosts = new WeakMap<AssistantContext, RequirementAssistantHost>();
const stepResults = new WeakMap<AssistantContext, () => unknown>();
const stepRuns = new WeakMap<AssistantContext, ToolRun>();

/** In-process only: a host result must stop later tools in the same model batch. */
export function attachAssistantStepResult(context: AssistantContext, getResult: () => unknown, run?: ToolRun): void {
  stepResults.set(context, getResult);
  if (run) stepRuns.set(context, { ...run });
  else stepRuns.delete(context);
}

/** Only an admitted host can identify the work. Never infer it from tool arguments. */
export function readToolRun(context: AssistantContext,
  assertRecovery: (scope: NonNullable<AssistantContext['recoveryScope']>) => Promise<unknown>): ToolRun | undefined {
  const host = hosts.get(context);
  if (host) return host.toolRun;
  const { plan_id, step_id, site_id, instance_id, user_id } = context.executionOptions;
  const step = stepRuns.get(context);
  if (step) return step.workId === plan_id && step.stepId === step_id ? step : undefined;
  const scope = context.recoveryScope;
  if (plan_id || step_id || context.agentType !== 'gear' || !scope?.turnId || scope.siteId !== site_id ||
      scope.instanceId !== instance_id || scope.userId !== user_id) return;
  return { host: 'gear', workId: scope.userMessageLogId, stepId: '', owner: scope.turnId,
    generation: scope.generation ?? 0, assertActive: async () => { await assertRecovery(scope); } };
}

export function readAssistantStepResult(context: AssistantContext): unknown {
  return stepResults.get(context)?.();
}

export function attachRequirementAssistantHost(context: AssistantContext, host: RequirementAssistantHost): void {
  hosts.set(context, host);
}

export function readRequirementAssistantHost(context: AssistantContext): RequirementAssistantHost | undefined {
  return hosts.get(context);
}

/** Apply before router closures capture tools. Do not let a runner create a competing owner. */
export function filterRequirementEnvironmentTools(environment: RequirementAssistantHost['environment'], tools: RoutedTool[]): RoutedTool[] {
  const workspaceNames = new Set(['read_files', 'list_files', 'search', 'apply_patch', 'exec', 'process_status', 'process_stop',
    'source_archive', 'deployment_create', 'deployment_environment_sync', 'deployment_status', 'tracking_install', 'platform_key_provision']);
  // Filter before the router captures the catalog: the wrong resource family is
  // not searchable or callable, rather than relying on a prompt to avoid it.
  return tools.filter(tool => environment === 'cloud'
    ? !workspaceNames.has(tool.name) && !tool.name.startsWith('sandbox_') && !['activate_coding_agents', 'update_repo'].includes(tool.name)
    : environment === 'workspace' ? !DIRECT_CLOUD_FILE_TOOLS.has(tool.name) : true);
}

export function guardRequirementAssistantTools(host: RequirementAssistantHost, tools: RoutedTool[]): RoutedTool[] {
  const selected = filterRequirementEnvironmentTools(host.environment, tools);
  return selected.map(tool => ({ ...tool, execute: async (args: any) => {
    await host.assertActive();
    if (['activate_coding_agents', 'update_repo'].includes(tool.name) ||
      (tool.name === 'instance_plan' && args?.action !== 'list') ||
      (tool.name === 'requirement_backlog' && !['get', 'list'].includes(args?.action)) ||
      (tool.name === 'requirement_status' && (args?.action ?? 'list') !== 'list') ||
      (tool.name === 'requirements' && !['get', 'list', 'read'].includes(args?.action))) {
      return { success: false, executed: false, error: 'Use the owned requirement_plan and requirement_progress tools. This runner cannot create another executor or change its execution authority.' };
    }
    return tool.execute(args);
  } }));
}