/**
 * Assistant Protocol Wrapper for Instance Plan Tool
 * Unified tool for managing instance plans (create, list, update)
 */

import { getInstancePlansCore } from '@/app/api/agents/tools/instance_plan/get/core';
import { createInstancePlanCore } from '@/app/api/agents/tools/instance_plan/create/core';
import { updateInstancePlanCore } from '@/app/api/agents/tools/instance_plan/update/core';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { requirementStepExecutionBlock } from '@/lib/services/requirement-execution-visibility';
import {
  assertRequirementPlanUpdateAllowed,
  isRunnerOwnedRequirementStepTerminal,
} from './requirement-plan-lock';

// Per-field cutoffs used to slim the `list` response.
// The orchestrator and other assistants just need an overview of existing
// plans (id, title, status, step list). Returning the full instructions /
// actual_output of every prior plan on every tool call inflates the chat
// history to 150-200 KB and has triggered "400 (no body)" responses from
// Gemini's v1beta/openai compat layer. The full record is still reachable
// via the standard HTTP endpoint when a UI/worker needs it.
const PLAN_TEXT_FIELD_LIMIT = 800;
const PLAN_DESCRIPTION_LIMIT = 400;
const STEP_TEXT_FIELD_LIMIT = 500;

type StringMap = Record<string, unknown>;

function truncateTextField(
  target: StringMap,
  field: string,
  limit: number,
): void {
  const value = target[field];
  if (typeof value !== 'string') return;
  if (value.length <= limit) return;
  target[field] = value.slice(0, limit);
  target[`${field}_truncated`] = true;
  target[`${field}_full_length`] = value.length;
}

function slimStep(step: unknown): unknown {
  if (!step || typeof step !== 'object') return step;
  const src = step as StringMap;
  const slim: StringMap = {
    id: src.id,
    title: src.title,
    order: src.order,
    status: src.status,
    type: src.type,
    role: src.role,
    skill: src.skill,
    requires_sandbox: src.requires_sandbox,
    requires_browser: src.requires_browser,
    browser_interaction_required: src.browser_interaction_required,
    browser_allowed_domains: src.browser_allowed_domains,
    browser_secret_names: src.browser_secret_names,
    test_command: src.test_command,
    started_at: src.started_at,
    completed_at: src.completed_at,
    duration_seconds: src.duration_seconds,
    retry_count: src.retry_count,
  };
  for (const field of ['description', 'instructions', 'expected_output', 'actual_output', 'error_message']) {
    if (typeof src[field] === 'string' && (src[field] as string).length > 0) {
      slim[field] = src[field];
      truncateTextField(slim, field, STEP_TEXT_FIELD_LIMIT);
    }
  }
  if (Array.isArray(src.success_criteria) && src.success_criteria.length > 0) {
    slim.success_criteria = src.success_criteria;
  }
  if (Array.isArray(src.validation_rules) && src.validation_rules.length > 0) {
    slim.validation_rules = src.validation_rules;
  }
  if (Array.isArray(src.artifacts)) {
    slim.artifacts_count = (src.artifacts as unknown[]).length;
  }
  return slim;
}

/**
 * Build a compact overview of a plan row. Preserves every identifier and
 * status field the caller needs to decide whether to create/update a plan,
 * but truncates the large free-text fields so the JSON stays small.
 */
function slimPlan(plan: unknown): unknown {
  if (!plan || typeof plan !== 'object') return plan;
  const src = plan as StringMap;
  const slim: StringMap = {
    id: src.id,
    title: src.title,
    plan_type: src.plan_type,
    status: src.status,
    priority: src.priority,
    instance_id: src.instance_id,
    site_id: src.site_id,
    user_id: src.user_id,
    agent_id: src.agent_id,
    created_at: src.created_at,
    updated_at: src.updated_at,
  };

  if (typeof src.description === 'string') {
    slim.description = src.description;
    truncateTextField(slim, 'description', PLAN_DESCRIPTION_LIMIT);
  }
  if (typeof src.instructions === 'string') {
    slim.instructions = src.instructions;
    truncateTextField(slim, 'instructions', PLAN_TEXT_FIELD_LIMIT);
  }
  if (typeof src.expected_output === 'string') {
    slim.expected_output = src.expected_output;
    truncateTextField(slim, 'expected_output', PLAN_TEXT_FIELD_LIMIT);
  }

  if (Array.isArray(src.success_criteria)) {
    slim.success_criteria_count = (src.success_criteria as unknown[]).length;
  }
  if (Array.isArray(src.validation_rules)) {
    slim.validation_rules_count = (src.validation_rules as unknown[]).length;
  }

  if (Array.isArray(src.steps)) {
    const rawSteps = src.steps as unknown[];
    slim.steps = rawSteps.map(slimStep);
    slim.steps_count = rawSteps.length;
  }

  return slim;
}

function slimListResponse(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw;
  const envelope = raw as StringMap;
  const data = envelope.data as StringMap | undefined;
  if (!data || !Array.isArray(data.plans)) return raw;
  return {
    ...envelope,
    data: {
      ...data,
      plans: (data.plans as unknown[]).map(slimPlan),
      _slimmed: true,
      _slim_note:
        'Fields description/instructions/expected_output and steps[*] free-text are truncated per entry. Use the HTTP endpoint or fetch by id for full bodies.',
    },
  };
}

export interface InstancePlanToolParams {
  action: 'create' | 'list' | 'update' | 'execute_step';
  
  // Common/Create/Update params
  instance_id?: string; // Required for create/list outside an instance context
  plan_id?: string; // Required for update
  title?: string;
  description?: string;
  plan_type?: 'objective' | 'task';
  instructions?: string;
  expected_output?: string;
  success_criteria?: any[];
  validation_rules?: any[];
  status?: 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled' | 'paused' | 'blocked';
  steps?: any[];
  site_id?: string;
  user_id?: string;
  agent_id?: string;
  is_template?: boolean;
  triggers?: any[];
  
  // List params
  limit?: number;
  offset?: number;

  // Execute step params
  step_id?: string;
  step_output?: string;
  step_status?: 'pending' | 'in_progress' | 'completed' | 'failed';
  /** Alias when the model passes the step title instead of the UUID. */
  step_title?: string;
  step_order?: number;
}

export function instancePlanTool(
  site_id: string,
  instance_id: string,
  user_id?: string,
  requirement_id?: string,
  definitionOnly = false,
) {
  return {
    name: 'instance_plan',
    description:
      'Manage instance plans. Plans are strict execution paths composed of steps that the system delegates to specialized sub-agents. Use action="create" to define a new plan — each step SHOULD set "skill" (preferred, any SKILL.md slug such as makinari-rol-frontend, makinari-rol-qa, makinari-obj-template-selection) and/or "role" (legacy slug such as frontend/backend/devops/content/investigate/plan/validate/report/qa/template_selection/orchestrator) so the system injects the right skill. Use action="list" in the current instance to get plan UUIDs, titles and statuses, including paused plans; use limit/offset for additional pages. Use action="update" to add steps or modify an existing plan. The harness may execute eligible steps after planning. Creating or editing a plan in direct Ask does not start it. Note: You can create a workflow template (repeatable process) instead of a one-off plan by passing is_template: true and an array of triggers.' +
      (definitionOnly ? ' Here you may edit an unstarted step definition, not set execution state. For an explicit lifecycle request use the native plan controls when available.' : '') +
      (requirement_id
        ? ' This tool is running in requirement context: action="create" is rejected while another non-template plan is active. action="update" cannot complete/fail steps or terminally transition plans; it may cancel a failing step only when replacing it during plan adaptation. Executor completion requests use action="execute_step", and only the runner persists them after gates. execute_step reports status; it does not start or resume an executor. Never claim that reporting in_progress scheduled work. Technical holds remain authoritative.'
        : ''),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: definitionOnly ? ['create', 'list', 'update'] : ['create', 'list', 'update', 'execute_step'],
          description: 'Action to perform on instance plans.'
        },
        instance_id: { type: 'string', description: 'Instance UUID (required for create/list if not running in instance context)' },
        plan_id: { type: 'string', description: 'Plan UUID (required for update, and execute_step)' },
        step_id: { type: 'string', description: 'Step UUID (preferred). Title or order also resolve against the active plan.' },
        step_title: { type: 'string', description: 'Fallback when step_id is unknown: match the step title on the active plan.' },
        step_order: { type: 'number', description: 'Fallback: 1-based or stored step.order on the active plan.' },
        step_output: { type: 'string', description: 'Output of the executed step (required for execute_step)' },
        step_status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'failed'], description: 'Status of the executed step (required for execute_step)' },
        title: { type: 'string', description: 'Plan title' },
        description: { type: 'string', description: 'Plan description' },
        plan_type: { type: 'string', enum: ['objective', 'task'], description: 'Type of plan. Must be one of: objective, task. Default: objective' },
        instructions: { type: 'string', description: 'Overall instructions for the plan' },
        expected_output: { type: 'string', description: 'Overall expected output of the plan' },
        success_criteria: { type: 'array', items: { type: 'string' }, description: 'Criteria for successful completion' },
        validation_rules: { type: 'array', items: { type: 'string' }, description: 'Rules for validating the plan execution' },
        status: { 
          type: 'string', 
          enum: ['pending', 'in_progress', 'completed', 'failed', 'cancelled', 'paused', 'blocked'],
          description: definitionOnly ? 'List filter only, e.g. paused. Do not set a status when authoring.' : 'Plan status. For create, use "pending" or leave empty for default.'
        },
        is_template: { type: 'boolean', description: 'If true, creates a workflow template (repeatable process) instead of a one-off execution. Saves as blocked status.' },
        triggers: { 
          type: 'array', 
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['cron', 'db_event', 'webhook', 'manual'], description: 'Trigger type' },
              cron: { type: 'string', description: 'Cron expression if kind is cron (e.g. "0 9 * * *")' },
              table: { type: 'string', description: 'Table name if kind is db_event (e.g. "records")' },
              op: { type: 'string', enum: ['insert', 'update', 'delete'], description: 'Database operation if kind is db_event' },
              filter: { type: 'object', description: 'Filter payload for db_event' }
            },
            required: ['kind']
          },
          description: 'Optional array of triggers when creating a workflow template'
        },
          steps: { 
            type: 'array', 
            items: { 
              type: 'object', 
              properties: {
                title: { type: 'string', description: 'Descriptive title of the step (e.g. "Frontend UI - Dashboard"). STRICTLY FORBIDDEN to use generic names like "Step 1" or "Execute step".' },
                description: { type: 'string', description: 'Description of the step' },
                order: { type: 'number', description: 'Order of execution' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'failed'], description: 'Status of the step' },
                type: { type: 'string', description: 'Type of step (e.g., task, research, content_creation)' },
                instructions: { type: 'string', description: 'Detailed instructions for the step' },
                expected_output: { type: 'string', description: 'Concrete terminal output. For structured data, use an object shape with named fields and letters/numbers/underscores only, for example { opportunities: [{ url: "url" }], total_opportunities: 0 }.' },
                success_criteria: { type: 'array', items: { type: 'string' }, description: 'Observable conditions that must be satisfied before requesting completion.' },
                validation_rules: { type: 'array', items: { type: 'string' }, description: 'Bounded checks and stop rules. Research steps must allow a not-reproducible conclusion after declared checks pass. This does not replace test_command when automated test evidence is required.' },
                role: { type: 'string', description: 'Optional legacy role slug for skill injection (frontend, backend, devops, content, qa, investigate, plan, validate, report, template_selection, orchestrator). Prefer setting "skill" instead — role is only used as a fallback when skill is empty.' },
                skill: { type: 'string', description: 'Preferred: explicit SKILL.md slug to inject (e.g. makinari-rol-frontend, makinari-rol-qa, makinari-obj-template-selection). Takes priority over role. One of skill or role must be set.' },
                requires_sandbox: { type: 'boolean', description: 'Enable sandbox tools for this step. Automatically implied by requires_browser=true.' },
                requires_browser: { type: 'boolean', description: 'Explicitly provision the browser tool for this step. Prefer this over relying on instruction keyword detection.' },
                browser_interaction_required: { type: 'boolean', description: 'Require a real click/fill/type/press after the initial browser snapshot and a fresh snapshot/get_text afterward. When omitted, the workflow gate infers this from the instructions.' },
                browser_allowed_domains: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Domains trusted to receive credentials through sandbox_browser value_env, for example ["freelancer.com", "*.freelancer.com"].',
                },
                browser_secret_names: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Exact environment-variable names this step may resolve through sandbox_browser value_env. Other instance variables remain inaccessible.',
                },
                test_command: { type: 'string', description: 'Exact automated test command the deterministic gate must execute after the agent changes (for example, "npm test -- assets-upload.test.ts"). Required whenever completion depends on automated test evidence; otherwise omit it.' },
                backlog_item_id: { type: 'string', description: 'UUID of the backlog item this step delivers (from `requirement_backlog action="list"`). Required for the Judge to run. Server auto-fills this when there is exactly one in_progress backlog item, but explicit is safer.' },
                protected_routes: { type: 'array', items: { type: 'string' }, description: 'Application routes that are expected to redirect unauthenticated visual probes to a local login page (for example, ["/dashboard/orders"]). Declare these explicitly so the gate skips login screenshots without hiding unexpected auth redirects.' },
                validation_targets: {
                  type: 'array',
                  description: 'Explicit deterministic targets. Only these targets may hard-fail route/API validation; inferred paths remain advisory. Non-GET APIs require a real payload. Set auth_required=true only for APIs that are expected to reject this unauthenticated probe.',
                  items: {
                    type: 'object',
                    properties: {
                      kind: { type: 'string', enum: ['page', 'api'] },
                      path: { type: 'string' },
                      method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'] },
                      expected_statuses: { type: 'array', items: { type: 'number' } },
                      payload: { description: 'Real request payload when a non-GET API target can be exercised safely.' },
                      auth_required: { type: 'boolean', description: 'API only. True when authentication is part of the contract and an unauthenticated 401/403 is an expected boundary. Omit or set false for public APIs.' },
                    },
                    required: ['kind', 'path'],
                  },
                },
                metadata: {
                  type: 'object',
                  description: 'Step metadata. For an exceptional standalone research step in build phase, blocking_unknown must name the concrete implementation blocker. Requirement repair_run, no_progress_adjudication, cron_cycle_id, cron_execution_generation and retry_count are host-owned: omit them on creation; updates may only echo exact persisted values, never create or change them.',
                  properties: {
                    backlog_item_id: { type: 'string' },
                    blocking_unknown: { type: 'string' },
                  },
                },
              },
              required: ['title', 'instructions', 'expected_output', 'success_criteria', 'validation_rules', 'skill'],
            },
            description: 'Array of flat plan steps. Do NOT nest objects inside steps.' 
          },
        site_id: { type: 'string', description: 'Site UUID' },
        user_id: { type: 'string', description: 'User UUID' },
        agent_id: { type: 'string', description: 'Agent UUID' },
        limit: { type: 'number', description: 'Limit results' },
        offset: { type: 'number', description: 'Offset results' },
      },
      required: ['action'],
    },
    execute: async (args: InstancePlanToolParams) => {
      const { action, ...params } = args;
      if (definitionOnly) {
        if (!site_id || !instance_id || !user_id || (params.site_id !== undefined && params.site_id !== site_id) ||
            (params.instance_id !== undefined && params.instance_id !== instance_id) || (params.user_id !== undefined && params.user_id !== user_id) ||
            Object.hasOwn(params, 'requirement_id')) throw new Error('Use only the current Robot and actor.');
        if (action === 'execute_step' || (action !== 'list' && params.status !== undefined)) {
          throw new Error('Plan authoring cannot set execution state. Use the native plan controls when available.');
        }
      }

      // Default instance_id if not provided but available in closure
      if (!params.instance_id && instance_id) {
        params.instance_id = instance_id;
      }

      // Prevent "default" from being passed as a UUID
      if (params.instance_id === 'default') {
        delete (params as any).instance_id;
      }
      
      // Default site_id if not provided but available in closure
      if (!params.site_id && site_id) {
        params.site_id = site_id;
      }

      // Default user_id if not provided but available in closure
      if (!params.user_id && user_id) {
        params.user_id = user_id;
      }

      if (action === 'create') {
        console.log('[InstancePlanTool] Creating instance plan with instance_id:', params.instance_id);
        if (!params.instance_id) {
             throw new Error('Missing required field: instance_id');
        }
        const { data: workflowRun } = await supabaseAdmin
          .from('instance_plans')
          .select('id')
          .eq('instance_id', params.instance_id)
          .eq('status', 'in_progress')
          .contains('metadata', { workflow_run: true })
          .limit(1)
          .maybeSingle();
        // Templates can be created even if a workflow run is active
        if (workflowRun && !params.is_template) {
          throw new Error('WORKFLOW MODE: do not create instance_plans. Execute the current step only.');
        }
        const body = {
          ...params,
          site_id: params.site_id || site_id,
          user_id: params.user_id || user_id,
          ...(requirement_id ? { requirement_id } : {}),
        };
        
        return definitionOnly ? createInstancePlanCore(body, { definitionOnly: true }) : createInstancePlanCore(body);
      }

      if (action === 'execute_step') {
        console.log('[InstancePlanTool] Executing step with plan_id:', params.plan_id, 'and step_id:', params.step_id);
        if (!params.plan_id) {
          return {
            success: false,
            error: 'Missing plan_id for execute_step. Use the instance_plan_id from CONTEXT.',
          };
        }
        if (!params.step_status) {
          return {
            success: false,
            error: 'Missing step_status for execute_step (pending | in_progress | completed | failed).',
          };
        }
        if (requirement_id && ['pending', 'in_progress'].includes(params.step_status)) {
          const reason = await requirementStepExecutionBlock(requirement_id, site_id);
          if (reason) return {
            success: false, execution_started: false, code: 'requirement_execution_blocked',
            error: reason, message: 'No step was changed and no execution was started. Resolve the authoritative hold through technical reconciliation.',
          };
        }
        if (isRunnerOwnedRequirementStepTerminal({
          requirementId: requirement_id,
          stepStatus: params.step_status,
        })) {
          return {
            success: true,
            noop: true,
            terminal_requested: true,
            requested_status: params.step_status,
            message:
              'Requirement plan terminal transitions are runner-owned. ' +
              'The request was not persisted directly; the cron executor must run the gate first.',
          };
        }

        try {
          const { resolveExecuteStepId } = await import('./resolve-execute-step');
          const { data: planRow } = await supabaseAdmin
            .from('instance_plans')
            .select('steps')
            .eq('id', params.plan_id)
            .maybeSingle();
          const resolved = resolveExecuteStepId({
            step_id: params.step_id,
            title: params.step_title || params.title,
            order: params.step_order,
            steps: (planRow?.steps as any[]) || [],
          });
          if (!resolved.stepId) {
            return { success: false, error: resolved.error };
          }
          params.step_id = resolved.stepId;

          const body = {
            plan_id: params.plan_id,
            site_id: params.site_id || site_id,
            instance_id: params.instance_id || instance_id,
            requirement_id,
            steps: [{
              id: resolved.stepId,
              actual_output: params.step_output,
              status: params.step_status,
            }],
          };
          const result = await updateInstancePlanCore(body);

          // Log the step execution
          if (params.instance_id || instance_id) {
            await supabaseAdmin.from('instance_logs').insert({
              instance_id: params.instance_id || instance_id,
              site_id: params.site_id || site_id,
              user_id: params.user_id || user_id,
              log_type: 'step_execution',
              level: 'info',
              message: `Step Execution: ${params.step_status} - ${params.step_output ? params.step_output.substring(0, 50) + '...' : 'No output'}`,
              details: {
                plan_id: params.plan_id,
                step_id: params.step_id,
                output: params.step_output,
                status: params.step_status
              }
            });
          }

          console.log('[InstancePlanTool] execute_step result:', result);
          return { ...result, execution_started: false,
            message: 'Step status recorded only. This operation does not start or resume an executor.' };
        } catch (error: any) {
          console.error('[InstancePlanTool] Error during execute_step:', error);
          // Re-throw the error or return a structured error response
          throw new Error(`Failed to execute step: ${error.message || 'Unknown error'}`);
        }
      }

      if (action === 'update') {
        if (!params.plan_id) {
            throw new Error('Missing required field for update: plan_id');
        }
        assertRequirementPlanUpdateAllowed({
          requirementId: requirement_id,
          status: params.status,
          // This preliminary status check has no stored snapshot. The core
          // validates full metadata/counter echoes against authoritative steps.
          steps: params.steps?.map(({ id, order, status }: { id?: string; order?: number; status?: string }) => ({ id, order, status })),
        });
        const body = {
          ...params,
          site_id: params.site_id || site_id,
          requirement_id,
        };
        
        return definitionOnly ? updateInstancePlanCore(body, { definitionOnly: true, actorId: user_id }) : updateInstancePlanCore(body);
      }

      if (action === 'list') {
        const filters = {
          ...params,
          site_id,
          instance_id: instance_id || params.instance_id,
        };
        const raw = await getInstancePlansCore(filters, { userId: user_id ?? null, internal: false });
        return slimListResponse(raw);
      }

      throw new Error(`Invalid action: ${action}`);
    },
  };
}
