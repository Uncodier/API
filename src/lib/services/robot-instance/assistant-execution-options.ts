import type { AIProvider } from '@/lib/custom-automation/ai-agent-executor';
import type { AssistantExecutionBoundary } from './assistant-execution-boundary';

export interface AssistantExecutionOptions {
  desktopHandoff?: true;
  /** Host-only callbacks, not JSON configuration. */
  executionBoundary?: AssistantExecutionBoundary;
  /** Owner-only workspace data is already in this model context. No shared text or tool logs. */
  ownerConnectorContext?: true;
  standalonePlanStep?: true;
  /** Server-owned actions only; the full checkpoint is retained by the host. */
  conversationContextView?: true;
  /** Reviewed Ask: do not publish candidate text before the host accepts it. */
  deferAnswer?: boolean;
  /** Caller hydrated user assets before adding native Records. Never resolve media from the private model transcript. */
  privateAssetsHydrated?: true;
  /** Report only checkpointed evidence: never resolve URLs or re-read saved PDF pages. */
  checkpointMediaOnly?: true;
  maxOutputTokens?: number;
  use_sdk_tools?: boolean;
  provider?: AIProvider;
  system_prompt?: string;
  custom_tools?: any[];
  instance_id?: string;
  site_id?: string;
  user_id?: string;
  requirement_id?: string;
  instance_node_id?: string;
  expected_results_amount?: number;
  ai_provider?: AIProvider;
  ai_model?: string;
  reasoningEffort?: import('@/lib/custom-automation/executor/types').ActOptions['reasoningEffort'];
  plan_id?: string;
  step_id?: string;
  enforceSingleTurn?: boolean;
  tool_overrides?: Record<string, any>;
  /** The messages argument already contains the full node conversation. */
  node_continuation?: { responseNodeIds: string[] };
}

export interface AssistantExecutionResult {
  text: string;
  output: any;
  usage: any;
  steps?: any[];
}

export interface AssistantStepExecutionResult extends AssistantExecutionResult {
  planContextOverflow?: true;
  messages: any[];
  isDone: boolean;
  continuation?: { responseNodeIds: string[] };
  executionStatus?: 'completed' | 'exhausted';
  resumable?: boolean;
}

/** Prepare the tools shared by bounded and legacy assistant execution. */
export async function prepareAssistantTools(
  _instance: any,
  options: AssistantExecutionOptions,
) {
  return { type: 'openrouter', tools: options.custom_tools || [] };
}