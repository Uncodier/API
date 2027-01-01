import type { UiMediaOutputType } from './ui-media-contract';
import type { WorkflowToolExecutionTracker } from '@/lib/services/workflow-robot/execution-tracker';
import type { AssistantSkillSelection } from './skill-selection';
import type { AssistantRecoveryScope } from '@/lib/services/robot-instance/assistant-recovery';
import type { AssistantImageAsset } from '@/lib/services/robot-instance/assistant-image-content';
import type { AssistantExecutionMode } from './execution-mode';

export interface AssistantContext {
  desktop?: import('./desktop/protocol').DesktopSession;
  askReview?: 'v1' | 'v2';
  priorAskRequests?: string[];
  /** Pinned to the agent whose background was included in this prepared prompt. */
  connectorAgentId?: string;
  /** Server route admission or protected recovery snapshot only; absent denies connectors. */
  callerSource?: 'interactive' | 'background';
  /** From verified user-session admission, never model or request body. */
  planControlSession?: true;
  leadBulkUserSession?: true;
  catalogUserSession?: true;
  /** Set by the workflow only before its first fresh, user-only turn. Never restored from a checkpoint. */
  initialPrivatePreflight?: true;
  connectorIdHint?: string;
  executionRouting?: import('@/lib/services/ai/customer-routing').ExecutionRoutingReference;
  executionMode?: AssistantExecutionMode;
  instance: any;
  systemPrompt: string;
  customTools: any[];
  agentType?: string;
  userPhone?: string;
  executionOptions: {
    use_sdk_tools: boolean;
    /** Logging/credits label (NOT the underlying LLM provider). */
    provider: 'openrouter' | 'azure' | 'openai' | 'gemini';
    instance_id: string;
    site_id: string;
    user_id: string;
    requirement_id?: string;
    plan_id?: string;
    step_id?: string;
    /** Server-only native step: never stream unprojected reports or retry dispatched tools. */
    standalonePlanStep?: true;
    /** Legacy labels are model-family hints; inference always uses OpenRouter. */
    ai_provider?: 'openrouter' | 'gemini' | 'azure' | 'openai';
    /** OpenRouter model ID, pinned to the history budget model during preparation. */
    ai_model?: string;
    reasoningEffort?: import('@/lib/custom-automation/executor/types').ActOptions['reasoningEffort'];
    // Inherited baseline time to determine if a sandbox file was modified this cycle.
    cycle_baseline_at?: string;
  };
  initialMessage: string;
  /** Only a cursor hint, never transcript bodies or a grant to run tools. */
  pendingCompaction?: { cursorLogId: string | null };
  previousRecordFailure?: import('@/lib/services/robot-instance/previous-record-failure').PreviousRecordFailure;
  hostScreen?: import('./host-screen').HostScreen;
  imageAssets: AssistantImageAsset[];
  hasLinkedRequirement: boolean;
  instanceNodeId?: string;
  expectedResultsAmount: number;
  toolOverrides?: Record<string, any>;
  uiMediaOutputType?: UiMediaOutputType;
  toolExecutionTracker?: WorkflowToolExecutionTracker;
  /** Expose only plan_result for a channel pre-response (no business tools). */
  preResponseOnly?: boolean;
  selectedSkills?: AssistantSkillSelection;
  approvedImport?: { url: string; sha256: string; userId: string };
  recoveryScope?: AssistantRecoveryScope;
  /** Set by the owning assistant workflow, never by request JSON or the model. */
  interactiveRecovery?: true;
  settledRecovery?: 'context' | 'evidence_only';
  /** Derived only from the claimed snapshot, not request/model arguments. */
  conversationRecoveryOnly?: boolean;
  nodeContinuation?: { responseNodeIds: string[] };
}
