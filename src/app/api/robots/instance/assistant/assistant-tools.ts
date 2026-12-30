import { normalizePhoneForStorage } from '@/lib/utils/phone-normalizer';
import { assistantConnectorContext, type ConnectorContextResolver } from '@/lib/connectors/host-context';
import { businessToolHost, readToolExecutionContext, type BusinessToolHost, type ToolExecutionContext, type ToolRun } from '@/lib/services/tool-execution-context';
import { businessAdmission, isBusinessTool, isReservedTool, summaryDispatch } from '@/lib/tools/business-policy';
import { priceListsTool } from '@/app/api/agents/tools/price_lists/assistantProtocol';
import { passRedeemableItemsTool } from '@/app/api/agents/tools/pass_redeemable_items/assistantProtocol';
import { hasInstanceHistoryScope } from '@/lib/services/robot-instance/instance-history-reader';

// Tool imports
import { generateImageTool } from '@/app/api/agents/tools/generateImage/assistantProtocol';
import { generateVideoTool } from '@/app/api/agents/tools/generateVideo/assistantProtocol';
import { generateAudioTool } from '@/app/api/agents/tools/generateAudio/assistantProtocol';
import { instanceTool } from '@/app/api/agents/tools/instance/assistantProtocol';
import { updateSiteSettingsTool } from '@/app/api/agents/tools/updateSiteSettings/assistantProtocol';
import { webSearchTool } from '@/app/api/agents/tools/webSearch/assistantProtocol';
import {
  routeTools,
  screenAccessFailure,
  type NativeTool,
  type RoutedTool,
} from '@/app/api/agents/tools/router/assistantProtocol';
import { skillLookupTool } from '@/app/api/agents/tools/sandbox/skill-lookup-tool';
import { externalSkillLookupTool } from '@/app/api/agents/tools/sandbox/external-skill-lookup-tool';
import { memoriesTool } from '@/app/api/agents/tools/memories/assistantProtocol';
import { tasksTool } from '@/app/api/agents/tools/tasks/assistantProtocol';
import { requirementsTool } from '@/app/api/agents/tools/requirements/assistantProtocol';
import type { RequirementCommandSource } from '@/lib/services/requirement-command';
import { offerOrphanPlanEnrollment } from './orphan-plan-readiness';
import { assertStandaloneCommandPlan } from './command-plan-guard';
import type { AssistantContext } from './types';
import { leadsTool } from '@/app/api/agents/tools/leads/assistantProtocol';
import { leadBulkOperationsTool } from '@/app/api/agents/tools/leads_bulk_operations/assistantProtocol';
import { createHrTools } from '@/lib/hr/tools';
import { createRecruitmentTools } from '@/lib/hr/recruitment';
import { createSalesContractTools } from '@/lib/sales-contracts/tools';
import { catalogCommerceTool } from '@/app/api/agents/tools/catalog_commerce/assistantProtocol';
import { reservationSchedulesTool } from '@/app/api/agents/tools/reservation_schedules/assistantProtocol';
import { calendarBlocksTool } from '@/app/api/agents/tools/calendar_blocks/assistantProtocol';
import { calendarsTool } from '@/app/api/agents/tools/calendars/assistantProtocol';
import { reservationsTool } from '@/app/api/agents/tools/reservations/assistantProtocol';
import { checkoutTool } from '@/app/api/agents/tools/checkout/assistantProtocol';
import { entitlementsTool } from '@/app/api/agents/tools/entitlements/assistantProtocol';
import { quotationItemsTool } from '@/app/api/agents/tools/quotation_items/assistantProtocol';
import { quotationsTool } from '@/app/api/agents/tools/quotations/assistantProtocol';
import { purchasesTool } from '@/app/api/agents/tools/purchases/assistantProtocol';
import { purchaseItemsTool } from '@/app/api/agents/tools/purchase_items/assistantProtocol';
import { createProcurementTools } from '@/lib/procurement/tools';
import { subscriptionPlanItemsTool } from '@/app/api/agents/tools/subscription_plan_items/assistantProtocol';
import { subscriptionsTool } from '@/app/api/agents/tools/subscriptions/assistantProtocol';
import { contentTool } from '@/app/api/agents/tools/content/assistantProtocol';
import { sendEmailTool } from '@/app/api/agents/tools/sendEmail/assistantProtocol';
import { configureEmailTool } from '@/app/api/agents/tools/configureEmail/assistantProtocol';
import { configureWhatsAppTool } from '@/app/api/agents/tools/configureWhatsApp/assistantProtocol';
import { salesOrderTool } from '@/app/api/agents/tools/sales-order/assistantProtocol';
import { salesTool } from '@/app/api/agents/tools/sales/assistantProtocol';
import { dealsTool } from '@/app/api/agents/tools/deals/assistantProtocol';
import { schedulingTool } from '@/app/api/agents/tools/scheduling/assistantProtocol';
import { analyzeICPTotalCountTool } from '@/app/api/agents/tools/analyzeICPTotalCount/assistantProtocol';
import { createIcpMiningTool } from '@/app/api/agents/tools/createIcpMining/assistantProtocol';
import { getFinderCategoryIdsTool } from '@/app/api/agents/tools/getFinderCategoryIds/assistantProtocol';
import { searchRegionVenuesTool } from '@/app/api/agents/tools/searchRegionVenues/assistantProtocol';
import { webhooksTool } from '@/app/api/agents/tools/webhooks/assistantProtocol';
import { categoriesTool } from '@/app/api/agents/tools/categories/assistantProtocol';
import { urlToMarkdownTool } from '@/app/api/agents/tools/urlToMarkdown/assistantProtocol';
import { urlToSitemapTool } from '@/app/api/agents/tools/urlToSitemap/assistantProtocol';
import { segmentsTool } from '@/app/api/agents/tools/segments/assistantProtocol';
import { campaignsTool } from '@/app/api/agents/tools/campaigns/assistantProtocol';
import { promotionsTool } from '@/app/api/agents/tools/promotions/assistantProtocol';
import { assetsTool } from '@/app/api/agents/tools/assets/assistantProtocol';
import { instancePlanTool } from '@/app/api/agents/tools/instance_plan/assistantProtocol';
import { recordCategoryTool } from '@/app/api/agents/tools/record_category/assistantProtocol';
import { recordTool, type PlanRecordWriter } from '@/app/api/agents/tools/record/assistantProtocol';
import { bindRequestTools, isAlwaysOnToolName, type ToolRequest } from '@/app/api/agents/tools/router/tool-routing-policy';
import type { PlatformContext } from '@/lib/tools/platform-knowledge';
import { createCanvasTools } from '@/app/api/agents/tools/canvas/assistantProtocol';
import {
  canUseToolScreen, guardToolScreen, isScreenGuardRejection, loadToolScreenAccess,
  ToolScreenAccessDenied, ToolScreenAccessUnavailable,
} from '@/app/api/agents/tools/router/screen-access';
import { workflowsTool } from '@/app/api/agents/tools/workflows/assistantProtocol';
import { copywritingTool } from '@/app/api/agents/tools/copywriting/assistantProtocol';
import { sendWhatsAppTool } from '@/app/api/agents/tools/sendWhatsApp/assistantProtocol';
import { sendChannelMessageTool } from '@/app/api/agents/tools/sendChannelMessage/assistantProtocol';
import { whatsappTemplateTool } from '@/app/api/agents/tools/whatsappTemplate/assistantProtocol';
import { conversationsTool } from '@/app/api/agents/tools/conversations/assistantProtocol';
import { messagesTool } from '@/app/api/agents/tools/messages/assistantProtocol';
import { reportTool } from '@/app/api/agents/tools/report/assistantProtocol';
import { createAccountTool, verifyAccountTool } from '@/app/api/agents/gear/whatsapp/tools';
import { instanceProjectTool } from '@/app/api/agents/tools/instance_project/assistantProtocol';
import { createProjectTool } from '@/app/api/agents/tools/createProject/assistantProtocol';
import { companiesTool } from '@/app/api/agents/tools/companies/assistantProtocol';
import { systemNotificationTool } from '@/app/api/agents/tools/system_notification/assistantProtocol';
import { requirementStatusTool } from '@/app/api/agents/tools/requirement_status/assistantProtocol';
import { requirementBacklogTool } from '@/app/api/agents/tools/requirement_backlog/assistantProtocol';
import { createHarnessDiagnosticTools, refreshHarnessToolManifest } from '@/lib/services/harness-diagnostics/tools';
import { instanceLogsTool } from '@/app/api/agents/tools/instance_logs/assistantProtocol';
import { instanceHistoryTool } from '@/app/api/agents/tools/instance_history/assistantProtocol';
import { audioToTextTool } from '@/app/api/agents/tools/audioToText/assistantProtocol';
import { analyzeVideoTool } from '@/app/api/agents/tools/analyzeVideo/assistantProtocol';
import { transactionsTool } from '@/app/api/agents/tools/transactions/assistantProtocol';
import { createSecretTool } from '@/app/api/agents/tools/createSecret/assistantProtocol';
import { listSiteSecretsTool } from '@/app/api/agents/tools/listSiteSecrets/assistantProtocol';
import { integrationApiRequestTool } from '@/app/api/agents/tools/integration_api_request/assistantProtocol';
import { socialMediaAccountsTool } from '@/app/api/agents/tools/socialMediaAccounts/assistantProtocol';
import { socialMediaPostsTool } from '@/app/api/agents/tools/socialMediaPosts/assistantProtocol';
import { socialMediaAnalyticsTool } from '@/app/api/agents/tools/socialMediaAnalytics/assistantProtocol';
import { audienceTool } from '@/app/api/agents/tools/audience/assistantProtocol';
import { sendBulkMessagesTool } from '@/app/api/agents/tools/sendBulkMessages/assistantProtocol';
import { publishTool } from '@/app/api/agents/tools/publish/assistantProtocol';
import { placeVoiceCallTool } from '@/app/api/agents/tools/placeVoiceCall/assistantProtocol';
import { activateCodingAgentsTool } from '@/app/api/agents/tools/activate_coding_agents/assistantProtocol';
import { updateRepoTool } from '@/app/api/agents/tools/update_repo/assistantProtocol';
import { showArtifactTool } from '@/app/api/agents/tools/show_artifact/assistantProtocol';
import { composioActionTool } from '@/app/api/agents/tools/composio/assistantProtocol';
import { readDocumentTool } from '@/app/api/agents/tools/read_document/assistantProtocol';
import type { UiMediaOutputType } from './ui-media-contract';
import { deliverFileTool } from './deliver-file-tool';
import { createTechnicalSupportTool, TECHNICAL_SUPPORT_TOOL_NAME, type TechnicalSupportAdmission } from './technical-support-tool';

// These names are host-owned even in raw/schema-only catalogs and on hosts without plan controls.
const isPlanControlName = (name: unknown) => name === 'start_plan' || name === 'pause_plan' || name === 'cancel_plan';
const salesContractNames = new Set(['sales_contracts', 'sales_contract_review', 'sales_contract_draft', 'sales_contract_billing']);
const recruitmentNames = new Set(['hr_jobs', 'hr_applications', 'hr_candidates', 'hr_interviews', 'hr_offers']);

/**
 * Helper to get all assistant tools including custom ones
 */
type BeforeEffect = (name: 'webSearch' | 'record', operation: unknown) => Promise<void>;
type HostDecorator = ((tools: RoutedTool[]) => RoutedTool[]) & { beforeEffect?: BeforeEffect };

export const getAssistantToolDefinitions = (
  siteId: string,
  userId: string | undefined,
  instanceId: string,
  customTools: any[] = [],
  agentType?: string,
  userPhone?: string,
  requirementId?: string,
  uiMediaOutputType?: UiMediaOutputType,
  approvedImport?: { url: string; sha256: string; userId: string },
  executionContext?: ToolExecutionContext,
  commandSource?: RequirementCommandSource,
  connectorContext?: ConnectorContextResolver,
  definitionOnly = false,
  beforeEffect?: BeforeEffect,
  planRecordWrite?: PlanRecordWriter,
  trash?: ToolRequest['trash'],
  business?: BusinessToolHost,
) => {
  const allowedMediaTool = uiMediaOutputType === 'image'
    ? 'generate_image'
    : uiMediaOutputType === 'video'
      ? 'generate_video'
      : uiMediaOutputType === 'audio'
        ? 'generate_audio'
        : null;
  const mediaToolNames = new Set(['generate_image', 'generate_video', 'generate_audio']);
  const filteredCustomTools = customTools.filter(tool => typeof tool?.name === 'string' && tool.name !== 'leads_bulk_operations' && !isChannelSetupName(tool.name) && tool.name !== 'canvas' && tool.name !== 'record' && tool.name !== 'webSearch' && tool.name !== TECHNICAL_SUPPORT_TOOL_NAME && !isPlanControlName(tool.name) &&
    !salesContractNames.has(tool.name) && !recruitmentNames.has(tool.name) && !(definitionOnly && tool?.name === 'instance_plan') &&
    (!uiMediaOutputType || !mediaToolNames.has(tool?.name) || tool.name === allowedMediaTool));
  const mediaTools = [
    generateImageTool(siteId, instanceId),
    generateVideoTool(siteId, instanceId),
    generateAudioTool(siteId, instanceId, {
      multilingualText: agentType === 'gear',
      forceWhatsAppCompatible: agentType === 'gear' && !userPhone?.includes('@'),
    }),
  ].filter((mediaTool) => {
    if (!uiMediaOutputType) return true;
    if (uiMediaOutputType === 'image') return mediaTool.name === 'generate_image';
    if (uiMediaOutputType === 'video') return mediaTool.name === 'generate_video';
    if (uiMediaOutputType === 'audio') return mediaTool.name === 'generate_audio';
    return false;
  });

  const tools = [
    ...filteredCustomTools,
    ...mediaTools,
    instanceTool(siteId, instanceId, userId),
    updateSiteSettingsTool(siteId),
    beforeEffect ? webSearchTool(siteId, op => beforeEffect('webSearch', op)) : webSearchTool(siteId),
    memoriesTool(siteId, userId ?? '', instanceId),
    tasksTool(siteId, userId),
    requirementsTool(siteId, userId, instanceId, commandSource),
    leadsTool(siteId, userId),
    contentTool(siteId, userId),
    sendEmailTool(siteId, instanceId),
    salesOrderTool(siteId),
    salesTool(siteId),
    dealsTool(siteId),
    catalogCommerceTool(siteId),
    promotionsTool(siteId, userId),
    reservationSchedulesTool(siteId),
    calendarBlocksTool(siteId),
    calendarsTool(siteId),
    reservationsTool(siteId),
    checkoutTool(siteId),
    entitlementsTool(siteId),
    quotationsTool(siteId),
    quotationItemsTool(siteId),
    purchasesTool(siteId),
    purchaseItemsTool(siteId),
    ...createProcurementTools({ siteId, userId }),
    subscriptionPlanItemsTool(siteId),
    subscriptionsTool(siteId),
    schedulingTool(siteId, instanceId, business ?? commandSource, userId),
    getFinderCategoryIdsTool(siteId),
    analyzeICPTotalCountTool(siteId),
    createIcpMiningTool(siteId),
    searchRegionVenuesTool(siteId),
    webhooksTool(),
    urlToMarkdownTool(),
    urlToSitemapTool(),
    segmentsTool(siteId, userId),
    campaignsTool(siteId, userId),
    assetsTool(siteId, userId),
    categoriesTool(siteId, userId),
    instancePlanTool(siteId, instanceId, userId, requirementId, definitionOnly),
    recordCategoryTool(siteId),
    // Raw definitions are exported too. Keep the service-backed handler guarded
    // even if a consumer invokes it without the instance's discovery router.
    guardToolScreen(beforeEffect ? recordTool(siteId, userId, op => beforeEffect('record', op)) : planRecordWrite
      ? recordTool(siteId, userId, undefined, planRecordWrite) : recordTool(siteId, userId, undefined, undefined, trash), { siteId, userId }),
    workflowsTool(siteId, userId),
    copywritingTool(siteId, userId),
    sendWhatsAppTool(siteId),
    sendChannelMessageTool(siteId),
    whatsappTemplateTool(siteId),
    conversationsTool(siteId, userId),
    messagesTool(siteId),
    reportTool(siteId, userId ?? ''),
    systemNotificationTool(siteId),
    requirementStatusTool(siteId, instanceId, { readOnly: Boolean(commandSource) }),
    requirementBacklogTool(siteId),
    companiesTool(business ? siteId : undefined),
    instanceLogsTool(siteId, userId ?? '', instanceId),
    // MCP's legacy "default" and schema-only catalogs have no real instance.
    // Do not construct a reader (or broaden its scope) in those contexts.
    ...(hasInstanceHistoryScope(siteId, instanceId) ? [instanceHistoryTool(siteId, instanceId, userId)] : []),
    transactionsTool(siteId, userId ?? ''),
    createProjectTool(userId ?? ''),
    audioToTextTool(siteId),
    analyzeVideoTool(siteId, instanceId),
    createSecretTool(siteId),
    listSiteSecretsTool(siteId, instanceId),
    integrationApiRequestTool(siteId, instanceId),
    socialMediaAccountsTool(siteId),
    socialMediaPostsTool(siteId),
    socialMediaAnalyticsTool(siteId),
    audienceTool(siteId, userId ?? '', instanceId),
    sendBulkMessagesTool(siteId),
    placeVoiceCallTool(siteId, userId),
    publishTool(siteId, userId ?? '', instanceId),
    skillLookupTool({ siteId, connectorContext }),
    externalSkillLookupTool(siteId, approvedImport?.userId, approvedImport),
    activateCodingAgentsTool(siteId, instanceId, commandSource),
    updateRepoTool(siteId, instanceId, userId),
    showArtifactTool(siteId, instanceId, userId ?? ''),
    readDocumentTool(),
    deliverFileTool(siteId, userId, instanceId, requirementId),
  ];

  if (agentType === 'gear') {
    let normalizedPhone: string | undefined = undefined;
    if (userPhone) {
      if (userPhone.includes('@')) {
        normalizedPhone = userPhone;
      } else {
        normalizedPhone = normalizePhoneForStorage(userPhone) || userPhone;
      }
    }
    tools.push(
      instanceProjectTool(userId ?? '', normalizedPhone),
      createAccountTool(),
      verifyAccountTool()
    );
  }

  if (requirementId) {
    const diagnosticContext = {
      siteId, instanceId, requirementId, userId,
      runtime: customTools.some(tool => tool?.name?.startsWith('sandbox_')) ? 'sandbox_executor' : 'assistant',
      toolNames: tools.map(tool => tool.name),
    };
    const diagnostics = createHarnessDiagnosticTools(diagnosticContext);
    diagnosticContext.toolNames.push(...diagnostics.map(tool => tool.name));
    tools.push(...diagnostics);
  }

  const privateContext = readToolExecutionContext(executionContext, siteId);
  const commandTools = commandSource ? tools.map(tool => ({
    ...tool,
    execute: async (args: any, ...context: any[]) => {
      // Interactive sessions submit intent; cron remains the only requirement
      // executor. Keep standalone plans and all read-only inspection available.
      if (tool.name === 'update_repo' ||
          (tool.name === 'requirement_backlog' && !['list', 'get'].includes(args?.action)) ||
          (tool.name === 'requirement_status' && (args?.action ?? 'list') !== 'list') ||
          (tool.name === 'instance_plan' && (requirementId || args?.requirement_id) && args?.action !== 'list')) {
        throw new Error('Submit requirement changes with requirements action="update". This conversation cannot start or mutate the requirement runner; queued changes execute on its sole owner.');
      }
      if (tool.name === 'instance_plan') await assertStandaloneCommandPlan(args, siteId, instanceId, requirementId);
      return (tool.execute as (...values: any[]) => any)(args, ...context);
    },
  })) : tools;
  // Decorate BEFORE routeTools closes over the definitions. Keep private context
  // out of schemas, enumerable metadata, model arguments, and tool-call logs.
  return (privateContext ? commandTools.map((tool) => ({
    ...tool,
    execute: (args: any) => tool.execute(args, readToolExecutionContext(privateContext, siteId)),
  })) : commandTools) as RoutedTool[];
};

export const getAssistantTools = (
  siteId: string,
  userId: string | undefined,
  instanceId: string,
  customTools: any[] = [],
  agentType?: string,
  userPhone?: string,
  requirementId?: string,
  uiMediaOutputType?: UiMediaOutputType,
  approvedImport?: { url: string; sha256: string; userId: string },
  executionContext?: ToolExecutionContext,
  commandSource?: RequirementCommandSource,
  decorateHostTools?: HostDecorator,
  connectorContext?: ConnectorContextResolver,
) => {
  const definitions = getAssistantToolDefinitions(siteId, userId, instanceId, customTools,
    agentType, userPhone, requirementId, uiMediaOutputType, approvedImport, executionContext, commandSource, connectorContext, false, decorateHostTools?.beforeEffect);
  return routeAssistantCatalog(definitions, { siteId, userId }, decorateHostTools);
};

// Apply decorators before routeTools captures the catalog. A generic decorator
// cannot introduce a privileged name; controls enter only via the private native branch.
const isChannelSetupName = (name: unknown) => name === 'configure_email' || name === 'configure_whatsapp';

function routeAssistantCatalog(definitions: RoutedTool[], scope: { siteId: string; userId?: string; beforeNative?: (name: string) => Promise<void> },
  decorate?: (tools: RoutedTool[]) => RoutedTool[], nativeTools: NativeTool[] = [], platform?: PlatformContext) {
  const decorated = decorate ? decorate(definitions) : definitions;
  return refreshHarnessToolManifest(routeTools([...decorated.filter(tool => typeof tool?.name === 'string' && !isChannelSetupName(tool.name) && !isPlanControlName(tool.name) &&
    !salesContractNames.has(tool.name) && !recruitmentNames.has(tool.name) && tool.name !== TECHNICAL_SUPPORT_TOOL_NAME && tool.name !== 'canvas' && tool.name !== 'leads_bulk_operations'), ...nativeTools], scope, platform));
}

const skillTools = new Set(['skill_lookup', 'external_skill_lookup']);

// The catalog is only a hint. The router still checks fresh permissions on
// every invocation, including when access changes during a live conversation.
function optionalSkill(tool: RoutedTool): RoutedTool {
  if (!skillTools.has(tool.name)) return tool;
  return { ...tool, async execute(...args: Parameters<RoutedTool['execute']>) {
    try { return await tool.execute(...args); }
    catch (error) {
      // A failed import or any other post-dispatch error must not look like a safe denial.
      if (!isScreenGuardRejection(error) ||
          !(error instanceof ToolScreenAccessDenied || error instanceof ToolScreenAccessUnavailable)) throw error;
      return { ...screenAccessFailure(error, true), hint: 'Do not retry skill lookup. Continue without it or explain the limitation if essential.' };
    }
  } };
}

/**
 * Builds a lazy connector gateway before host decorators. Key presence never
 * grants access; only an explicitly admitted interactive host can resolve it.
 */
export async function getInstanceAssistantTools(
  siteId: string,
  userId: string | undefined,
  instanceId: string,
  customTools: any[] = [],
  agentType?: string,
  userPhone?: string,
  requirementId?: string,
  uiMediaOutputType?: UiMediaOutputType,
  approvedImport?: { url: string; sha256: string; userId: string },
  executionContext?: ToolExecutionContext,
  commandSource?: RequirementCommandSource,
  decorateHostTools?: HostDecorator,
  connectorHost: 'assistant' | 'workflow' = 'workflow',
  connectorAgentId?: string,
  connectorIdHint?: string,
  sourceDigest?: string,
  leadBulkUserSession?: true,
  catalogUserSession?: true,
  beforePrivateRead?: () => Promise<void>,
  freshHrUserSession?: true,
  directAsk?: { live?: ToolRequest; planControl?: { context: AssistantContext; onStartRequested: (planId: string) => void; onQueued?: (id:string)=>void } },
  technicalSupport?: TechnicalSupportAdmission,
  planRecordWrite?: PlanRecordWriter,
  toolRun?: ToolRun,
  assertAskActive?: () => Promise<void>,
) {
  const connectorContext = assistantConnectorContext({ siteId, userId, instanceId, host: connectorHost, agentId: connectorAgentId, requestId: commandSource?.actionId, sourceDigest, connectorIdHint, beforePrivateRead, ...(catalogUserSession === true && connectorHost === 'assistant' && { catalogUserSession: true as const }) });
  const gateway = composioActionTool(connectorContext,{accountPinned:connectorIdHint!==undefined});
  if (beforePrivateRead) {
    // Construct the routed closure over the actual host gateway only. Filtering
    // tool names after routing alone would leave native send/write tools inside.
    if (!connectorIdHint || !catalogUserSession || connectorHost !== 'assistant') return [];
    return routeTools([gateway], {siteId,userId});
  }
  const run = !directAsk && connectorHost === 'workflow' ? toolRun : undefined;
  const business = businessToolHost({ siteId, userId, instanceId, requirementId },
    leadBulkUserSession && connectorHost === 'assistant' && !toolRun ? commandSource : undefined,
    !commandSource && !agentType && !userPhone && !connectorIdHint && !uiMediaOutputType && !approvedImport ? run : undefined);
  const interactiveAction = business && 'actionId' in business ? business : undefined;
  const delegated = business && 'run' in business ? business : undefined;
  // A claimed objective must never fall through to legacy workflow handlers
  // if the host identity is incomplete or no longer matches this catalog.
  if (toolRun?.host === 'requirement' && toolRun.requirement && !delegated) throw Error('Objective tool scope mismatch');
  const candidate = directAsk?.live;
  const live = candidate && interactiveAction && !agentType && !connectorIdHint && !approvedImport &&
    !decorateHostTools && !requirementId && !uiMediaOutputType && !userPhone && candidate.siteId === siteId &&
    candidate.instanceId === instanceId && candidate.userId === userId && candidate.actionId &&
    candidate.actionId === interactiveAction.actionId ? candidate : undefined;
  const instanceTools = [
    ...customTools.filter(tool => typeof tool?.name === 'string' && !tool.name.startsWith('hr_') &&
      !['use_composio_tools', 'leads_bulk_operations'].includes(tool.name) && (!business || !isReservedTool(tool.name))),
    // A generic workflow gateway is not a connector grant. Do not advertise
    // disabled account operations to the objective or resolve private accounts.
    ...(!delegated ? [gateway] : []),
    // No background or service-role fallback: only a live HTTP request can delegate HR.
    ...(interactiveAction && freshHrUserSession === true && live?.hr?.dispatch
      ? createHrTools(interactiveAction, live.hr.dispatch, live.hr.beforeOnboard) : []),
  ];

  const definitions = getAssistantToolDefinitions(siteId, userId, instanceId, instanceTools,
    agentType, userPhone, requirementId, uiMediaOutputType, approvedImport, executionContext, commandSource, connectorContext,
    directAsk !== undefined, decorateHostTools?.beforeEffect, planRecordWrite, live?.trash, business);
  const planControl = directAsk?.planControl;
  const bound = planControl && connectorHost === 'assistant' && !decorateHostTools && connectorIdHint === undefined &&
    agentType === undefined && userPhone === undefined && requirementId === undefined && uiMediaOutputType === undefined &&
    !approvedImport && commandSource && commandSource.siteId === siteId && commandSource.userId === userId && commandSource.instanceId === instanceId;
  const native = bound ? await import('./plan-control-tools') : undefined;
  const controls = native && planControl ? native.planControlTools(planControl.context, commandSource, planControl.onStartRequested) : [];
  if (controls.length) {
    const plan = definitions.find(tool => tool?.name === 'instance_plan');
    if (plan && commandSource) {
      plan.description += ` ${native!.PLAN_CONTROL_INSTRUCTION}`;
      offerOrphanPlanEnrollment(plan, { ...commandSource }, planControl?.onQueued);
    }
  }
  const supportScope = technicalSupport?.scope;
  const support = technicalSupport && supportScope && !uiMediaOutputType && connectorIdHint === undefined &&
    commandSource && supportScope.siteId === siteId && supportScope.instanceId === instanceId && supportScope.userId === userId &&
    commandSource.siteId === siteId && commandSource.instanceId === instanceId && commandSource.userId === userId &&
    supportScope.userMessageLogId === commandSource.actionId && (technicalSupport.host === 'gear'
      ? agentType === 'gear' && connectorHost === 'workflow' : agentType === undefined && connectorHost === 'assistant')
    ? [createTechnicalSupportTool(technicalSupport)] : [];
  // Never grant project provisioning from a background actor, Gear, or tool-supplied IDs.
  const channelSetup = interactiveAction && !connectorIdHint && !agentType && !uiMediaOutputType && !requirementId && !decorateHostTools
    ? [configureEmailTool(siteId, interactiveAction.userId), configureWhatsAppTool(siteId, interactiveAction.userId)] : [];
  const summaries = delegated && run?.requirement?.ownInstance === true ? summaryDispatch(delegated) : undefined;
  const recruitment = summaries ? createRecruitmentTools(summaries, 'summary') : live?.recruitment && freshHrUserSession === true
    ? createRecruitmentTools(live.recruitment) : [];
  const contracts = summaries ? createSalesContractTools(summaries, 'summary') : live?.salesContracts ? createSalesContractTools(live.salesContracts) : [];
  const resourceSets = !userId || connectorIdHint || approvedImport ? []
    : candidate && interactiveAction && !agentType ? bindRequestTools({siteId,userId,instanceId,actionId:interactiveAction.actionId},candidate)
    : run ? createCanvasTools({siteId,userId,instanceId}, { ...run, requirement: undefined }) : [];
  const scope = { siteId, userId, ...(business && { beforeNative: businessAdmission(business, assertAskActive) }) };
  const nativeTools = [...controls, ...support, ...channelSetup, ...contracts, ...recruitment, ...resourceSets,
    ...(business ? [leadBulkOperationsTool(business), priceListsTool(siteId), passRedeemableItemsTool(siteId, true)] : [])];
  const interactive = connectorHost === 'assistant';
  const mapEnabled = userId && !connectorIdHint && !approvedImport && !agentType && !uiMediaOutputType &&
    (interactive || run?.host === 'requirement');
  if (!mapEnabled && (!interactive || !definitions.some(tool => skillTools.has(tool.name)))) {
    return routeAssistantCatalog(definitions, scope, decorateHostTools, nativeTools);
  }
  const access = await loadToolScreenAccess({ siteId, userId }).catch(error => {
    if (error instanceof ToolScreenAccessUnavailable) return null;
    throw error;
  });
  // Direct schemas are visible to inference immediately. Routed tools must
  // stay behind the live router so a denied call is not reported as missing.
  const visible = definitions.filter(tool => !(skillTools.has(tool.name) ||
    (business && isBusinessTool(tool.name) && isAlwaysOnToolName(tool.name))) || canUseToolScreen(tool.name, access));
  const platform = mapEnabled && access ? { access, intent: readToolExecutionContext(executionContext, siteId)?.intent,
    skills: canUseToolScreen('skill_lookup', access) } : undefined;
  const catalog = routeAssistantCatalog(visible, scope, decorateHostTools, nativeTools, platform);
  return catalog.map(optionalSkill);
}
