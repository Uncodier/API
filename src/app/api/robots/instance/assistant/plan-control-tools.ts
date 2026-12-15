import { z } from 'zod';
import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';
import type { RequirementCommandSource } from '@/lib/services/requirement-command';
import { SILENT_CONTINUE_PROMPT } from '@/lib/services/robot-instance/assistant-respawn-policy';
import { controlAssistantPlan, type PlanControlCommand } from './plan-control-store';
import type { AssistantContext } from './types';

const uuid = z.string().length(36).uuid();
const input = z.object({ plan_id: uuid }).strict();
const sourceSchema = z.object({ siteId: uuid, instanceId: uuid, userId: uuid, actionId: uuid }).strict();

const descriptions = {
  start: 'Request execution of an existing standalone plan, or resume its remaining work after a pause. A start_requested receipt is not confirmation that any step ran or completed.',
  pause: 'Pause an existing standalone plan and preserve its work for later. Use for a temporary hold, not cancellation or pausing the Robot itself.',
  cancel: 'Cancel an existing standalone plan and its unfinished work. This is terminal; cancellation does not undo work that already happened. Do not use for a temporary pause.',
} satisfies Record<PlanControlCommand, string>;

export const PLAN_CONTROL_INSTRUCTION = `For an explicit request to start or resume, temporarily pause, or permanently cancel an existing standalone plan, call start_plan, pause_plan, or cancel_plan respectively through the native tools router. Use only an exact plan_id from the user or instance_plan action="list"; include paused plans and paginate when needed. If several plans fit, ask which one. Never guess a plan ID or assume the most recent plan is intended. A status question or a plan proposal is not permission to act. If cancellation was requested, do not resume the plan or repeat its last tool to determine what happened. Report the actual receipt: start_requested is not completion. If an outcome is unclear, inspect the current plan and available history yourself using read-only tools. Do not ask the user to reconcile execution, infer that an unknown effect succeeded, or replay it.`;

/** Called only for the ordinary catalog branch, after excluding private and hosted work.
 * The adapter independently verifies the current trusted action and plan at dispatch. */
export function planControlTools(context: AssistantContext, commandSource: RequirementCommandSource | undefined,
  onStartRequested: (planId: string) => void): RoutedTool[] {
  const { instance, executionOptions: options, recoveryScope: scope } = context;
  if (context.planControlSession !== true || context.callerSource !== 'interactive' || context.executionMode !== 'direct' ||
      context.interactiveRecovery !== true || scope?.generation !== 0 || context.expectedResultsAmount !== 1 ||
      context.settledRecovery !== undefined || context.conversationRecoveryOnly || context.preResponseOnly || context.nodeContinuation !== undefined ||
      context.instanceNodeId !== undefined || context.connectorIdHint !== undefined || context.agentType !== undefined ||
      context.userPhone !== undefined || context.toolExecutionTracker || context.approvedImport || context.uiMediaOutputType ||
      context.hasLinkedRequirement !== false || instance?.requirement_id || instance?.is_archived === true ||
      options.requirement_id !== undefined || options.plan_id !== undefined || options.step_id !== undefined ||
      options.use_sdk_tools !== false || context.toolOverrides !== undefined || !Array.isArray(context.customTools) || context.customTools.length ||
      (context.selectedSkills && (context.selectedSkills.skill_mode !== 'auto' || context.selectedSkills.skills?.length !== 0)) ||
      !context.initialMessage?.trim() || context.initialMessage.includes(SILENT_CONTINUE_PROMPT) ||
      context.initialMessage.includes('[Reference Context from linked node ')) return [];

  // Capture a validated copy, not a mutable reference or a fallback to request/model scope.
  const parsed = sourceSchema.safeParse(commandSource);
  if (!parsed.success) return [];
  const source = parsed.data;
  if (source.siteId !== scope.siteId || source.instanceId !== scope.instanceId || source.userId !== scope.userId ||
      source.actionId !== scope.userMessageLogId || source.siteId !== options.site_id || source.instanceId !== options.instance_id ||
      source.userId !== options.user_id || source.siteId !== instance?.site_id || source.instanceId !== instance?.id ||
      source.userId !== instance?.user_id) return [];

  return (['start', 'pause', 'cancel'] as const).map(command => ({
    name: `${command}_plan`, effect: 'write',
    description: `${descriptions[command]} Use only for an explicit user request and one unambiguous plan in this Robot.`,
    parameters: { type: 'object', additionalProperties: false, required: ['plan_id'],
      properties: { plan_id: { type: 'string', format: 'uuid', description: 'Exact UUID of the requested plan, not a step or instance ID.' } } },
    execute: async (args: unknown) => {
      const request = input.safeParse(args);
      if (!request.success || !Object.hasOwn(args as object, 'plan_id')) return { success: false, executed: false,
        effectStarted: false, code: 'INVALID_TOOL_ARGUMENTS', error: 'Supply only plan_id, the exact plan UUID.' };
      const planId = request.data.plan_id.toLowerCase();
      const receipt = await controlAssistantPlan(source, planId, command);
      if (command === 'start' && receipt.success === true && receipt.outcome === 'start_requested' && receipt.plan_id === planId) {
        onStartRequested(planId);
      }
      return receipt;
    },
  }));
}
