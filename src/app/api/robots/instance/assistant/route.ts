import { NextRequest, NextResponse } from 'next/server';
import { askLevels, defaultAskLevel } from '@/lib/services/ai/ask-brain';
import { randomBytes } from 'node:crypto';
import { parseResourceContext, resourceFields, resourceOwnership, type ResourceContext } from '@/lib/tools/resource-context';
import { linkedAskRecordIds } from '@/lib/services/robot-instance/ask-record-links';
import { admitAssistantRouting, supportsAskEffort, validateAssistantInferenceAdmission } from './execution-routing';
import { z } from 'zod';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { start } from 'workflow/api';
import { bindQueueRun } from '@/lib/services/robot-instance/queue-reconciliation';
import { runAssistantWorkflow } from './workflow';
import { AskSubmissionError, claimAskSubmission, firstAskInstanceId } from './ask-submission';
import { assistantResponseStream } from './response-stream';
import { NEW_ASK_NAME, scheduleNewAskTitle } from './new-ask-title';
import { normalizePublishToolOverrides } from './publish-tool-overrides';
import { approvedCommunityImport, assistantSkillSelectionSchema, resolveAssistantSkillSelection } from './skill-selection';
import { canAccessSite } from '@/lib/security/site-access';
import { isSiteSkillManager } from '@/lib/services/site-skill-access';
import { isNodeSpecificContext, NODE_CONTEXT_REQUIRES_NODE, NODE_CONTEXT_REQUIRES_NODE_MESSAGE } from './node-context-boundary';
import { canToolPrincipalAccessSite, resolveToolRequestPrincipal } from '@/lib/security/tool-request-principal';
import { assistantInstanceAccess } from '@/lib/security/assistant-instance-access';
import { effortAccessStatus } from './effort-access';
import { isPlainPlanControlContext } from './plan-control-admission';
import { resolveAssistantRequestMode } from './execution-mode';

// ------------------------------------------------------------------------------------
// POST /api/robots/instance/assistant
// Assistant route that triggers a Vercel Workflow for execution
// ------------------------------------------------------------------------------------

export const maxDuration = 800; // 13 min (Pro + Fluid Compute); falls back to 300s without it


const AssistantSchema = z.object({
  workspace_provider: z.enum(['desktop','cloud']).optional(),
  instance_id: z.string().uuid('instance_id must be valid UUID').transform(value => value.toLowerCase()).optional(),
  connector_id_hint: z.string().uuid().transform(value => value.toLowerCase()).optional(),
  ...resourceFields,
  instance_node_id: z.string().uuid().optional(),
  expected_results_amount: z.number().int().min(1).max(20).optional().default(1),
  message: z.string().min(1, 'message is required'),
  site_id: z.string().min(1, 'site_id is required when creating new instance').optional(),
  user_id: z.string().uuid().optional(),
  tools: z.array(z.any()).optional().default([]),
  use_sdk_tools: z.boolean().optional().default(false),
  system_prompt: z.string().optional(),
  context: z.string().optional(),
  tool_overrides: z.record(z.any()).optional(),
  request_id: z.string().min(1).max(200).refine(value => value.trim().length > 0, 'request_id cannot be blank').optional(),
  execution_mode: z.enum(['direct', 'harness']).optional(),
  reasoning_effort: z.enum(askLevels).optional(),
  ...assistantSkillSelectionSchema.shape,
});

const screenNodeDenied=()=>NextResponse.json({success:false,execution_started:false,error:{
  code:'SCREEN_HOST_REQUIRED',message:'This node requires the screen-bound assistant.'}},{status:409});

export async function POST(request: NextRequest) {
  let claimedTurn: { instance_id: string; user_log_id: string } | undefined;
  try {
    const principal = await resolveToolRequestPrincipal(request);
    if (!principal) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    const rawBody = await request.json();
    const nativeRoute = /\/assistant\/desktop\/?$/.test(request.nextUrl.pathname);
    if (nativeRoute !== (rawBody?.workspace_provider === 'desktop') || (!nativeRoute && rawBody?.proof != null)) {
      return NextResponse.json({execution_started:false,error:'Desktop endpoint required.'},{status:400});
    }
    if (rawBody && typeof rawBody === 'object' && ['screen_context','collection_context','screen_read_only','screen_intent','screen_status','node_run_updated_at'].some(key => Object.hasOwn(rawBody,key))) {
      return NextResponse.json({ success:false, execution_started:false, error:{code:'SCREEN_HOST_REQUIRED',message:'Use the screen-bound assistant endpoint.'} }, {status:400});
    }
    // Do not log request payload: it can contain private context and prompts.
    
    let parsedBody;
    try {
      parsedBody = AssistantSchema.parse(rawBody);
    } catch (zodError: any) {
      return NextResponse.json({ success: false, error: 'Invalid request data', details: zodError.errors }, { status: 400 });
    }

    // Node-shaped requests must not fall through to conversation execution or
    // normalize node overrides before a scoped node can be resolved durably.
    if (/\/assistant\/connector\/?$/.test(request.nextUrl.pathname) && !parsedBody.connector_id_hint) {
      return NextResponse.json({ error: 'Selected connector account required.' }, { status: 400 });
    }
    if (parsedBody.connector_id_hint && (principal.internal || !principal.userId || !parsedBody.instance_id || parsedBody.instance_node_id)) {
      return NextResponse.json({ error: 'Connector selection requires an interactive instance conversation.' }, { status: 400 });
    }
    if (parsedBody.instance_node_id && !parsedBody.instance_id) return NextResponse.json({success:false,execution_started:false,
      error:{code:'NODE_INSTANCE_REQUIRED',message:'A node requires its persisted instance.'}}, {status:400});
    const hasNodeContext = isNodeSpecificContext(parsedBody.context);
    if (hasNodeContext && !parsedBody.instance_node_id) {
      return NextResponse.json({
        success: false,
        error: { code: NODE_CONTEXT_REQUIRES_NODE, message: NODE_CONTEXT_REQUIRES_NODE_MESSAGE },
      }, { status: 400 });
    }

    // Validate credits PRE-FLIGHT before starting any workflow
    const site_id_for_validation = parsedBody.site_id || (parsedBody.instance_id ? (await supabaseAdmin.from('remote_instances').select('site_id').eq('id', parsedBody.instance_id).single()).data?.site_id : null);
    if (site_id_for_validation && !await canToolPrincipalAccessSite(principal, site_id_for_validation)) {
      return NextResponse.json({ error: 'Site access denied' }, { status: 403 });
    }
    
    const {
      instance_id: providedInstanceId,
      instance_node_id: providedNodeId,
      expected_results_amount: expectedResults,
      message,
      site_id: providedSiteId,
      user_id: providedUserId,
      tools: customTools,
      use_sdk_tools,
      system_prompt,
    } = parsedBody;
    const executionMode = resolveAssistantRequestMode(parsedBody.execution_mode, system_prompt);
    if (providedInstanceId && providedSiteId) {
      const { data: scope } = await supabaseAdmin.from('remote_instances')
        .select('site_id').eq('id', providedInstanceId).maybeSingle();
      if (scope && scope.site_id !== providedSiteId) {
        return NextResponse.json({ error: 'Instance does not belong to site' }, { status: 403 });
      }
    }
    const selectionSiteId = providedSiteId || site_id_for_validation;
    if (!selectionSiteId) return NextResponse.json({ error: 'site_id is required' }, { status: 400 });
    const verifiedUserId = principal.userId;
    const catalogUserSession = principal.userSession === true && !principal.internal && executionMode === 'direct' && !providedNodeId && expectedResults === 1;
    // A pinned resource has no Brain control. Do not apply a conversation's
    // preference or the ordinary Ask model pair to that separate destination.
    const ordinaryAsk = catalogUserSession && parsedBody.resource_context === undefined && (!system_prompt || system_prompt === 'answer');
    let desktop: import('./desktop/protocol').DesktopSession | undefined;
    if (nativeRoute) {
      if (!ordinaryAsk || !verifiedUserId || !providedInstanceId || !request.headers.has('authorization')) {
        return NextResponse.json({execution_started:false,error:'Interactive Desktop Ask required.'},{status:403});
      }
      try {
        const { admitDesktop } = await import('./desktop/protocol');
        desktop = admitDesktop(rawBody,verifiedUserId);
      } catch {
        return NextResponse.json({execution_started:false,error:'Desktop authorization unavailable.'},{status:403});
      }
    }
    let reasoningEffort = parsedBody.reasoning_effort;
    if (reasoningEffort) {
      if (!ordinaryAsk || !verifiedUserId) return NextResponse.json({execution_started:false,error:'Interactive Ask required.'},{status:403});
      const status=await effortAccessStatus(request,selectionSiteId,verifiedUserId);
      if (status!==200) return NextResponse.json({execution_started:false,error:'Effort preference unavailable.'},{status});
    }
    if (catalogUserSession && !parsedBody.request_id) {
      return NextResponse.json({ success: false, execution_started: false, error: {
        code: 'ASSISTANT_REQUEST_ID_REQUIRED', message: 'A request ID is required for an interactive Ask submission.',
      } }, { status: 400 });
    }
    let resourceContext: ResourceContext | undefined;
    try { resourceContext = parseResourceContext(parsedBody.resource_context); }
    catch { return NextResponse.json({ execution_started:false, error:'Invalid resource selection.' }, {status:400}); }
    const liveEligible = catalogUserSession && !parsedBody.connector_id_hint && !customTools.length && !use_sdk_tools &&
      !parsedBody.tool_overrides && (!system_prompt || system_prompt === 'answer');
    if (resourceContext && (!liveEligible || !verifiedUserId || !request.headers.has('authorization'))) return NextResponse.json({execution_started:false,error:'A pinned resource requires a signed-in Robots Ask.'},{status:403});
    let recordIds: string[] = [];
    if (catalogUserSession) {
      try { recordIds = linkedAskRecordIds(message); }
      catch (error) {
        if (!(error instanceof RangeError)) throw error;
        return NextResponse.json({ success: false, execution_started: false, error: {
          code: 'ASK_RECORD_LINK_LIMIT', message: 'Reference at most eight distinct Records per Ask turn.',
        } }, { status: 400 });
      }
    }
    const leadBulkUserSession = principal.userSession === true && !principal.internal && !providedNodeId && expectedResults === 1;
    const leadBulkAdmission = leadBulkUserSession ? { lead_bulk_user_session: true } : {};
    // Keep ordinary first-send credit and skill validation before allocating a
    // conversation. A node caller must additionally pass the existing parent
    // authorization (and for user sessions, the node RLS/type preflight).
    let checkedParent: {site_id:string;user_id:string;status:string;is_archived:boolean}|undefined;
    if (providedNodeId && providedInstanceId) {
      const {data:parent,error}=await supabaseAdmin.from('remote_instances').select('site_id, user_id, status, is_archived').eq('id',providedInstanceId).single();
      if(error || !parent || parent.site_id!==site_id_for_validation) return NextResponse.json({success:false,execution_started:false,error:'Instance unavailable'},{status:error?503:404});
      const status=await assistantInstanceAccess(request,principal,{...parent,id:providedInstanceId},providedNodeId);
      if(status===409) return screenNodeDenied();
      if(status!==200) return NextResponse.json({success:false,execution_started:false,error:'Node unavailable'},{status});
      if(parent.is_archived) throw new Error('instance_archived');
      checkedParent=parent;
    }
    const executionRouting = site_id_for_validation ? await admitAssistantRouting(site_id_for_validation) : undefined;
    if (resourceContext && !executionRouting) return NextResponse.json({execution_started:false,error:'Routing unavailable.'},{status:503});
    if (site_id_for_validation && executionRouting) {
      const hasCredits = await validateAssistantInferenceAdmission(site_id_for_validation, executionRouting);
      if (!hasCredits) {
        return NextResponse.json(
          { success: false, error: 'Insufficient credits for assistant execution', code: 'INSUFFICIENT_CREDITS' },
          { status: 402 }
        );
      }
    }

    // Legacy node callers may send only shared output preferences in context.
    // Node execution is selected by the request-level node ID, not those fields.
    const normalizedToolOverrides = providedNodeId ? normalizePublishToolOverrides(
      parsedBody.context,
      parsedBody.tool_overrides,
    ) : parsedBody.tool_overrides;

    const requestedImport = approvedCommunityImport(message);
    const trustedImportUserId = verifiedUserId && z.string().uuid().safeParse(verifiedUserId).success
      ? verifiedUserId : null;
    // Internal service calls retain existing behavior but never authorize a write via a user_id in the body.
    let approvedImport: { url: string; sha256: string; userId: string } | undefined;
    if (requestedImport && trustedImportUserId) {
      const hasSiteAccess = await canAccessSite(request, selectionSiteId);
      const isManager = hasSiteAccess && await isSiteSkillManager(selectionSiteId, trustedImportUserId);
      if (!isManager) return NextResponse.json({ error: 'Site manager access required to import skills' }, { status: 403 });
      approvedImport = { ...requestedImport, userId: trustedImportUserId };
    }
    // Required skills are embedded in the prompt, outside the tool catalog.
    // Never silently downgrade an explicit selection to an automatic Ask.
    if (!principal.internal && parsedBody.skill_mode === 'required') {
      const { assertToolScreenAccess, ToolScreenAccessDenied, ToolScreenAccessUnavailable } =
        await import('@/app/api/agents/tools/router/screen-access');
      try {
        await assertToolScreenAccess('skill_lookup', { siteId: selectionSiteId, userId: verifiedUserId ?? undefined });
      } catch (error) {
        if (!(error instanceof ToolScreenAccessDenied || error instanceof ToolScreenAccessUnavailable)) throw error;
        return NextResponse.json({ success: false, execution_started: false, error: {
          code: error.code, message: error instanceof ToolScreenAccessDenied
            ? 'Skills access is required. Remove the selected skills or ask an administrator for access.'
            : 'Skills access could not be verified. Try again later.',
        } }, { status: error.status });
      }
    }
    let selectedSkills;
    try {
      selectedSkills = await resolveAssistantSkillSelection(selectionSiteId, parsedBody);
    } catch (error) {
      return NextResponse.json({ error: error instanceof Error ? error.message : 'Invalid skill selection' }, { status: 400 });
    }

    let instanceId = providedInstanceId;
    let siteId = selectionSiteId;
    let userId: string | undefined;
    let instanceStatus: string | undefined;
    let created = false;
    let createdRevision: string | undefined;
    let observeFirstSend = false;
    const connectorIdHint = parsedBody.connector_id_hint;

    if (!instanceId) {
      const { data: site, error } = await supabaseAdmin.from('sites').select('id,user_id').eq('id', siteId).single();
      if (error || !site) return NextResponse.json({ error: 'Site not found' }, { status: 404 });
      siteId = site.id;
      userId = principal.internal ? providedUserId || site.user_id : principal.userId!;
      if (!userId) return NextResponse.json({ error: 'Assistant actor unavailable' }, { status: 403 });
      const reservedId = parsedBody.request_id && firstAskInstanceId(siteId, userId, principal.internal, parsedBody.request_id);
      const inserted = await supabaseAdmin.from('remote_instances').insert({
        ...(reasoningEffort && { reasoning_effort: reasoningEffort }),
        ...(reservedId ? { id: reservedId } : {}), name: NEW_ASK_NAME, instance_type: 'ubuntu',
        status: 'uninstantiated', site_id: siteId, user_id: userId, created_by: userId, timeout_hours: 1,
      }).select('id,updated_at').single();
      if (!inserted.error && inserted.data?.id && (!reservedId || inserted.data.id === reservedId)) {
        instanceId = inserted.data.id;
        created = true;
        createdRevision = inserted.data.updated_at;
      } else if (reservedId && inserted.error?.code === '23505') {
        // A concurrent creation must pass existing-row authorization as well.
        instanceId = reservedId;
        observeFirstSend = true;
      } else {
        throw new AskSubmissionError('ASSISTANT_ADMISSION_UNCONFIRMED');
      }
    }
    if (!instanceId) throw new AskSubmissionError('ASSISTANT_ADMISSION_UNCONFIRMED');

    let planControlSession = false;
    if (!created) {
      const { data: instance, error } = checkedParent ? {data:checkedParent,error:null} : await supabaseAdmin.from('remote_instances')
        .select('site_id, user_id, status, is_archived, reasoning_effort').eq('id', instanceId).single();
      if (error || !instance || !site_id_for_validation || instance.site_id !== site_id_for_validation ||
          (!providedInstanceId && instance.user_id !== userId)) {
        return NextResponse.json({ error: 'Instance not found' }, { status: 404 });
      }
      const rowAccess = checkedParent ? 200 : await assistantInstanceAccess(request, principal, { ...instance, id: instanceId });
      if (rowAccess !== 200) return NextResponse.json({ error: rowAccess === 503 ? 'Instance verification unavailable' : 'Instance unavailable' }, { status: rowAccess });
      if (instance.is_archived === true) throw new Error('instance_archived');
      if (reasoningEffort && instance.user_id !== verifiedUserId) {
        return NextResponse.json({execution_started:false,error:'Effort preference requires instance ownership.'},{status:403});
      }
      if (ordinaryAsk && instance.user_id === verifiedUserId && 'reasoning_effort' in instance) {
        reasoningEffort ??= instance.reasoning_effort ?? undefined;
      }
      siteId = instance.site_id;
      userId = principal.internal ? providedUserId || instance.user_id : principal.userId!;
      instanceStatus = instance.status || 'running';
      // Admit the capability, not a command. Only an actual native tool call
      // made during this human turn may request a specific plan transition.
      planControlSession = Boolean(providedInstanceId && catalogUserSession && verifiedUserId && instance.user_id === verifiedUserId &&
        (!system_prompt || system_prompt === 'answer') && !connectorIdHint && !customTools.length && !use_sdk_tools &&
        !normalizedToolOverrides && !recordIds.length && !approvedImport && selectedSkills.skill_mode === 'auto' &&
        !selectedSkills.skills.length && isPlainPlanControlContext(parsedBody.context));
      // Explicit Record links are lookup keys, not a grant. The linked-record
      // gate rechecks this actor's instance, screen and row RLS on every use.
      if (connectorIdHint) {
        if (instance.user_id !== principal.userId) {
          return NextResponse.json({ error: 'Selected account unavailable for this conversation.' }, { status: 403 });
        }
        const { getVisibleConnector } = await import('@/lib/connectors/account-access');
        try { await getVisibleConnector(siteId, principal.userId!, connectorIdHint); }
        catch (error) {
          const { ConnectorError } = await import('@/lib/connectors/types');
          const status = error instanceof ConnectorError && error.status < 500 ? 404 : 503;
          return NextResponse.json({ error: 'Selected account unavailable for this conversation.' }, { status });
        }
      }
    }
    if (!userId) return NextResponse.json({ error: 'Assistant actor unavailable' }, { status: 403 });
    if (resourceContext && (recordIds.length || approvedImport)) return NextResponse.json({execution_started:false,error:'Conflicting private targets.'},{status:400});
    // The verified live bearer, not the wording of the message, admits discovery.
    // A pinned editor cannot fall back to an unbound conversation.
    if (desktop) {
      if (!liveEligible || recordIds.length || approvedImport || !executionRouting) {
        return NextResponse.json({execution_started:false,error:'Incompatible Desktop context.'},{status:400});
      }
      try {
        const { standalone } = await import('./desktop/store');
        await standalone(desktop.scope);
        const { getTrackingRedisClient } = await import('@/lib/utils/tracking-redis-client');
        await getTrackingRedisClient().ping();
      } catch {
        return NextResponse.json({execution_started:false,error:'Desktop workspace unavailable.'},{status:409});
      }
      planControlSession = false;
    }
    const eligible = !desktop && liveEligible && verifiedUserId && !recordIds.length && !approvedImport && executionRouting;
    const effortSupported = ordinaryAsk && executionRouting
      ? await supportsAskEffort(executionRouting) : undefined;
    // Resolve after authorization, without changing the caller's replay digest.
    if (ordinaryAsk) reasoningEffort ??= defaultAskLevel;
    const askOptions = {
      ...(reasoningEffort && { reasoningEffort }),
      ...(!desktop && ordinaryAsk && !recordIds.length && !approvedImport && !connectorIdHint &&
        !customTools.length && !use_sdk_tools && !normalizedToolOverrides &&
        process.env.ASSISTANT_OBJECTIVE_SITES?.split(',').some(id => id.trim() === siteId) && { askReview:'v2' as const }),
    };
    function withCapability(response: Response) {
      if (effortSupported !== undefined) response.headers.set('X-Ask-Effort-Supported', String(effortSupported));
      return response;
    }
    const ownerProof = eligible && request.headers.has('authorization') ? randomBytes(32).toString('hex') : undefined;
    const userAction = await claimAskSubmission({ instanceId, siteId, userId, principal, body: parsedBody, observeFirstSend, connectionPolicy: catalogUserSession,
      details: { ...(ownerProof && resourceOwnership(ownerProof)), ...leadBulkAdmission, ...(planControlSession && { plan_control_session: true }), ...(recordIds.length > 0 && { ask_linked_record_ids: recordIds }), ...(providedInstanceId ? { instance_status: instanceStatus } : { is_creation: true }),
        ...askOptions, ...(desktop && {workspace_provider:'desktop'}), status: 'running', instance_node_id: providedNodeId, execution_mode: executionMode } });
    const turn = { instance_id: instanceId, user_log_id: userAction.id };
    if (userAction.replay) {
      // A durable admission is not a workflow result. Never start/join by
      // timestamps, trust an unverified run ID, or return a previous answer.
      return NextResponse.json({ replayed: true, ...turn, action_status: userAction.status,
        code: 'ASSISTANT_REQUEST_RECORDED' }, { status: 202, headers: { 'Cache-Control': 'private, no-store' } });
    }
    claimedTurn = turn;
    if (ownerProof && executionRouting && verifiedUserId) {
      const { requestBoundAsk } = await import('./request-bound-ask');
      // Start only for the winning admission. The workflow receives an action
      // pointer, never a bearer, owner proof, selector, prompt or live result.
      const requestDeadline = Date.now() + 750_000;
      const run = await start(runAssistantWorkflow, [instanceId, '', siteId, verifiedUserId, [], false,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        { userMessageLogId: userAction.id, requestDeadline }]);
      await bindQueueRun(userAction.id, run.runId, 'standby');
      if (createdRevision) scheduleNewAskTitle(request,{instanceId,siteId,userId:verifiedUserId,createdRevision},message);
      return withCapability(requestBoundAsk(request, {...askOptions, siteId, instanceId, actorId:verifiedUserId, actionId:userAction.id,
        ownerProof, message, context:resourceContext, routing:executionRouting, selectedSkills,
        planControlSession, standby: { run, requestDeadline },
        contextString:parsedBody.context, systemPrompt:system_prompt}));
    }
    // Persisting a conversational turn must not implicitly resume plans or advance
    // requirement execution, even for its owner. Changes and explicit retries go
    // through the requirements command queue, which arbitrates execution claims.
    // Start the interactive workflow with the trusted action identity only.
    const workflowRun = await start(runAssistantWorkflow, [
      instanceId,
      message,
      siteId,
      userId,
      customTools,
      use_sdk_tools,
      system_prompt,
      undefined,
      undefined,
      providedNodeId,
      expectedResults,
      parsedBody.context,
      normalizedToolOverrides,
      { ...askOptions, ...(desktop && {desktop}), selectedSkills, approvedImport, userMessageLogId: userAction.id, executionMode, executionRouting, ...(planControlSession && { planControlSession: true }),
        modelProfile: 'instance-assistant',
        ...(connectorIdHint ? { connectorIdHint } : {}), callerSource: principal.internal ? 'background' : 'interactive',
        ...(catalogUserSession ? { catalogUserSession: true } : {}), ...(leadBulkUserSession ? { leadBulkUserSession: true } : {}) }
    ]);

    if (executionMode === 'direct' && !providedNodeId && !principal.internal) {
      await bindQueueRun(userAction.id, workflowRun.runId, 'direct');
    }
    if (createdRevision && catalogUserSession && verifiedUserId && !recordIds.length && !approvedImport) {
      scheduleNewAskTitle(request, { instanceId, siteId, userId: verifiedUserId, createdRevision }, message);
    }
    return withCapability(assistantResponseStream(workflowRun, instanceId, userAction.id, { signal: request.signal,
      ...(desktop && {desktop}),
      actor: { siteId, userId: verifiedUserId, requestId: parsedBody.request_id } }));

  } catch (err: any) {
    if (err instanceof Error && err.message==='screen_node_required') return screenNodeDenied();
    if (err instanceof Error && err.message==='generic_node_unavailable') return NextResponse.json({success:false,execution_started:false,error:'Node unavailable'},{status:404});
    if (claimedTurn) {
      // The workflow SDK has no idempotency key. A rejected start may have
      // committed: do not retry, mark the owner failed, or invite another send.
      return NextResponse.json({ success: false, ...claimedTurn, error: { code: 'ASSISTANT_START_UNCONFIRMED',
        message: 'The assistant turn was recorded but its start could not be confirmed. Check this conversation before sending again.' } }, { status: 503 });
    }
    if (err instanceof Error && err.message.includes('instance_archived')) {
      // The database admission guard covers archival racing the preflight read.
      // Do not revive or mark the archived owner as failed after reassignment.
      return NextResponse.json({ success: false,
        error: { code: 'INSTANCE_ARCHIVED', message: 'This instance is archived. Continue in the requirement’s active instance.' },
      }, { status: 409 });
    }
    if (err instanceof Error && err.message.includes('requirement_execution_busy')) {
      // Admission was rejected before inserting the user action. Do not mark
      // the healthy owner as failed or retry by creating another instance.
      return NextResponse.json({
        success: false,
        error: { code: 'REQUIREMENT_EXECUTION_BUSY', message: 'This instance is already executing the requirement. Wait for the current cycle to finish before sending another instruction.' },
      }, { status: 409 });
    }
    if (err instanceof Error && err.message === 'plan_execution_busy') {
      return NextResponse.json({ success: false, execution_started: false, error: { code: 'PLAN_EXECUTION_BUSY',
        message: 'This plan still owns the current turn. No new instruction was submitted. Wait for the turn to finish.' } }, { status: 409 });
    }
    if (err instanceof AskSubmissionError) {
      return NextResponse.json({ success: false, error: { code: err.code, message: err.message } },
        { status: err.code === 'ASSISTANT_REQUEST_CONFLICT' ? 409 : 503 });
    }
    // Check if it's an insufficient credits error
    if (err?.name === 'InsufficientCreditsError' || err?.message?.includes('Insufficient credits')) {
      return NextResponse.json(
        { success: false, error: err.message, code: 'INSUFFICIENT_CREDITS' },
        { status: 402 } // 402 Payment Required
      );
    }
    
    return NextResponse.json({
      success: false,
      error: { code: 'ASSISTANT_START_FAILED', message: 'Failed to start assistant execution. Please try again.' },
    }, { status: 500 });
  }
}
