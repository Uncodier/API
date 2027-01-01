import { after } from 'next/server';
import type { ObjectiveOutcome } from './ask-objective';
import type { Run } from 'workflow/api';
import type { ResourceContext, ResourceReceipt as Receipt } from '@/lib/tools/resource-context';
import { ScreenError, errorCodes, uncertainResourceEffect } from '@/lib/tools/resource-errors';
import { bindResource } from '@/lib/tools/resource-binding';
import type { ExecutionRoutingReference } from '@/lib/services/ai/customer-routing';
import { initializeAssistantRecovery, markAssistantRecoveryInFlight, assertAssistantRecoveryActive,
  checkpointAssistantRecovery, type AssistantRecoveryScope } from '@/lib/services/robot-instance/assistant-recovery';
import { dehydrateMessageImages } from '@/lib/services/robot-instance/vision-message-images';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { prepareAssistantContext } from './assistant-context';
import { withAssistantRouting } from './execution-routing';
import { prepareInteractiveContext, runOrdinaryRequest } from './request-ordinary';
import type { AssistantSkillSelection } from './skill-selection';
import type { SalesContractDispatch } from '@/lib/sales-contracts/tools';
import { bindHrDispatch } from '@/lib/hr/transport';
import { assistantRuntimeProvenance } from '@/lib/services/robot-instance/assistant-context-version';
import { createRedactor } from '@/lib/harness/security';
import { recordLiveTool } from './request-tool-history';
import { setUserMessageStatus } from './user-message-log';

export type LiveAsk = {
  reasoningEffort?: import('./types').AssistantContext['executionOptions']['reasoningEffort'];
  askReview?: 'v1' | 'v2';
  siteId:string; instanceId:string; actorId:string; actionId:string;
  planControlSession?:boolean;
  standby?: { run: Pick<Run<unknown>, 'runId' | 'wakeUp'>; requestDeadline: number };
  ownerProof:string; message:string; context?:ResourceContext;
  routing:ExecutionRoutingReference; selectedSkills:AssistantSkillSelection;
  contextString?:string; systemPrompt?:string;
};

type Ordinary = {assistant_response:string;objective_outcome?:ObjectiveOutcome;resource_outcome?:never;error?:never;resource_receipt?:never};
type Delivery = Ordinary | { released: true } | {
  objective_outcome?:ObjectiveOutcome;
  resource_outcome:'completed'|'failed'|'paused';
  assistant_response?:string; resource_receipt?:Receipt;
  error?: ReturnType<ScreenError['publicError']> & {stage:string};
};

// The existing trusted user action owns billing, cancellation and the native SQL
// fence. Never send its proof, tool transcript or editor selection to Workflow.
export async function executeLiveAsk(request:Request, input:LiveAsk, signal:AbortSignal,
  live?: { detached(): boolean; protect(): void }):Promise<Delivery> {
  const {siteId, instanceId, actorId, actionId, message, routing, selectedSkills, contextString, systemPrompt} = input;
  const base = {siteId,instanceId,userId:actorId,userMessageLogId:actionId,generation:0};
  let scope: AssistantRecoveryScope = base;
  const assertActive = async () => {
    signal.throwIfAborted();
    await assertAssistantRecoveryActive(scope);
    signal.throwIfAborted();
  };
  const revision = await withAssistantRouting(siteId, routing, () => initializeAssistantRecovery(scope, {
    callerSource:'interactive', executionMode:'direct', modelProfile:'instance-assistant',
    reasoningEffort:input.reasoningEffort, askReview:input.askReview,
    catalogUserSession:true, leadBulkUserSession:true, executionRouting:routing, expectedResultsAmount:1,
    customTools:[], useSdkTools:false, selectedSkills, systemPrompt, contextString,
  }));
  let stage='discovery';
  let receiptNotice=(receipt:Receipt)=>'Resource operation verified.';
  let notice: string | undefined;
  let delivery:Delivery;
  const address = {site_id:siteId,instance_id:instanceId,user_id:actorId,parent_log_id:actionId};
  let outcome:{objective_outcome?:ObjectiveOutcome}={};
  const answerLog = (text:string) => ({...address,log_type:'agent_action',level:'info',message:text,
    details:{...assistantRuntimeProvenance(),...outcome,response_type:'assistant_step',execution_mode:'conversation',raw_text:text,user_log_id:actionId}});
  let document=!!input.context;
  let enrolled: string[] | undefined;
  let verified: Receipt | undefined;
  let verify: (() => Promise<Receipt | undefined>) | undefined;
  const complete = async () => {
    if (!scope.turnId || !await setUserMessageStatus(actionId,'completed',0,undefined,undefined,scope.turnId)) {
      throw Error('Completion not confirmed');
    }
    if (enrolled?.length) {
      const { notifyEnrolledPlans } = await import('./enrollment-event');
      await notifyEnrolledPlans(enrolled);
    }
  };
  try {
    await assertActive();
    const context = await prepareAssistantContext(instanceId,message,siteId,actorId,[],false,systemPrompt,
      undefined,undefined,undefined,1,contextString,undefined,selectedSkills,undefined,undefined,
      'direct',routing,undefined,'instance-assistant',{scope,reasoningEffort:input.reasoningEffort});
    context.recoveryScope = scope;
    if (input.reasoningEffort) context.executionOptions.reasoningEffort = input.reasoningEffort;
    if (input.askReview) context.askReview = input.askReview;
    context.executionRouting = routing;
    await prepareInteractiveContext(context,input,scope);
    // The prompt agent binding requires a pristine checkpoint. Admission of
    // document operations then requires the same action to be in flight.
    const begin = async (expected: string) => {
      const permit = await markAssistantRecoveryInFlight(base,undefined,'turn',expected);
      if (typeof permit !== 'object' || !permit.turnId) throw Error('Ask ownership not confirmed');
      context.recoveryScope = scope = { ...base, turnId:permit.turnId };
    };
    await begin(revision);
    await assertActive();
    const resource = bindResource(request, {siteId, instanceId, actorId, actionId, ownerProof:input.ownerProof,
      message, signal, reasoningEffort:input.reasoningEffort, live:{routing,assertActive}}, input.context);
    const tools = resource.inspect;
    if(resource.adapter?.notice)receiptNotice=resource.adapter.notice;
    verify = resource.receipt;
    // Pinned targets must be authorized before inference, not silently unpinned.
    if (input.context) await tools();
    const checkpoint = async (rows: any[]): Promise<'continue' | 'released'> => {
      await assertActive();
      if (document) throw Error('Delegated operations must stay live');
      // Reconstruct media references on a detached copy. Never serialize the
      // live system prompt, in-memory frames, source data or credentials.
      const messages = dehydrateMessageImages(rows.filter(row => row.role !== 'system').map(row => ({...row})));
      const release = !!live?.detached();
      let revision: string | undefined, compact: any[] | undefined;
      const status = await checkpointAssistantRecovery(scope, { messages, ...(release && { requestHandoff:true }) },
        (value, window) => { revision = value; compact = window; });
      if (status !== 'saved' || !revision) throw Error('Request checkpoint unavailable');
      scope = context.recoveryScope = base;
      if (release) return 'released';
      await begin(revision);
      if (compact) {
        const system = rows.filter(row => row.role === 'system');
        rows.splice(0, rows.length, ...system, ...compact);
      }
      return 'continue';
    };
    const turn={context,assertActive,signal,tools,adapter:resource.adapter,receipt:verify,...(live && { checkpoint, currentScope:()=>scope }),
      recordTool:recordLiveTool(address,assertActive),
      vision:resource.vision,validateCompletion:resource.validateCompletion,
      onVerified:(receipt: Receipt) => { verified = { ...receipt }; },stage:(value:string)=>{stage=value;}};
    // Only this HTTP closure has the delegated request and action proof. Neither
    // belongs in AssistantContext, a tool schema, a checkpoint or the standby run.
    const ordinary = !input.context && /^[a-f0-9]{64}$/.test(input.ownerProof) &&
      !/(?:^|;\s*)market_fit_demo_site_id=/.test(request.headers.get('cookie') ?? '');
    const ensureLive = async () => {
      await assertActive();
      if (document || request.signal.aborted || signal.aborted || live?.detached()) throw Error('Live request unavailable');
    };
    const delegate = async () => {
      await ensureLive();
      const { delegatedActorRpc } = await import('@/lib/tools/delegated-store');
      const rpc = await delegatedActorRpc(request, actorId);
      await ensureLive();
      return rpc;
    };
    const hr = ordinary
      ? { dispatch: bindHrDispatch({siteId, instanceId, userId: actorId, actionId}, input.ownerProof, delegate, ensureLive),
          beforeOnboard: ensureLive } : undefined;
    const salesContracts: SalesContractDispatch | undefined = ordinary
      ? async (name, args) => {
        const rpc = await delegate();
        const draft = args.action === 'create_draft';
        if (draft && name !== 'sales_contract_draft') throw Error('Draft unavailable');
        const contextRead = ['templates', 'for_quote', 'prepare_send'].includes(args.action);
        const result = await rpc(draft ? 'assistant_create_draft' : contextRead ? 'assistant_contract_context' : 'sales_contract_assistant', {
          p_site: siteId, p_instance: instanceId, p_action: actionId, p_proof: input.ownerProof,
          p_tool: name, p_input: args,
        });
        await ensureLive();
        return result;
      } : undefined;
    const recruitment: import('@/lib/hr/recruitment').RecruitmentDispatch | undefined = ordinary
      ? async (name, args) => {
        const rpc = await delegate();
        const draft = args.action === 'create_draft';
        if (draft && name !== 'hr_jobs') throw Error('Draft unavailable');
        const summary = await rpc(draft ? 'assistant_create_draft' : 'recruitment_assistant', {
          p_site: siteId, p_instance: instanceId, p_action: actionId, p_proof: input.ownerProof, p_tool: name, p_input: args,
        });
        await ensureLive();
        return summary;
      } : undefined;
    const trash = ordinary && context.instance?.user_id === actorId
      ? (await import('./confirm-record-trash')).bindRecordTrash({ siteId, instanceId, actionId, actorId, proof: input.ownerProof }, delegate, ensureLive)
      : undefined;
    const result=await runOrdinaryRequest(turn,()=>{document=true; live?.protect();},!!input.context,{salesContracts,recruitment,hr,trash});
    if (result.released) return { released: true };
    if(result.objectiveOutcome)outcome={objective_outcome:result.objectiveOutcome};
    enrolled = input.planControlSession ? result.enrolledPlanIds : undefined;
    if(!document || result.planId || result.logged){
      await assertActive();
      if(result.planId){
        if (!scope.turnId) throw Error('Missing live permit');
        const {startConfirmedPlan}=await import('./request-plan');
        await startConfirmedPlan(input,result.planId,scope.turnId);
        return {assistant_response:'Plan start requested. Check the conversation for progress.'};
      }
      if(!result.text.trim() || (!result.logged && (await supabaseAdmin.from('instance_logs').insert(answerLog(result.text))).error))throw Error('Answer not confirmed');
      await complete();
      return {assistant_response:result.text,...outcome};
    }
    stage = 'verification';
    const receipt = result.receipt;
    if (!receipt && !result.text.trim()) throw new ScreenError('unknown_outcome');
    if (receipt) notice = receiptNotice(receipt);
    const redact = createRedactor([input.ownerProof, request.headers.get('authorization')?.replace(/^Bearer\s+/i,'') ?? '']);
    delivery = {resource_outcome:'completed',...outcome,...(receipt ? {resource_receipt:receipt} : {}),
      ...(result.text.trim() ? {assistant_response:redact(result.text)} : {})};
  } catch (error) {
    if(!document){
      if (scope.turnId) await setUserMessageStatus(actionId,'paused',0,undefined,undefined,scope.turnId);
      throw Error('Assistant execution not confirmed');
    }
    let e = error instanceof ScreenError ? error : new ScreenError('unknown_outcome');
    // A later provider/credit failure cannot undo a confirmed edit. Return
    // the receipt only after rechecking the live grant and exact journal.
    if (verified) {
      const current = !signal.aborted && await verify?.().catch(() => undefined);
      if (!current || JSON.stringify(current) !== JSON.stringify(verified)) {
        verified = undefined;
        e = new ScreenError('unknown_outcome');
      }
    }
    const paused = !!verified || uncertainResourceEffect(e.code);
    const reason = e.code === 'forbidden' ? 'Check workspace assistant access and your permissions.'
      : e.code === 'unknown_outcome' ? 'The outcome is unconfirmed. Check revision history and usage before requesting the edit again.'
      : e.code === 'unavailable' ? 'The operation could not be verified.' : errorCodes[e.code][1];
    notice = `Resource ${stage} (${e.code}): ${reason}`;
    if (verified) notice = `${receiptNotice(verified)} The remaining work paused. ${notice}`;
    delivery = {resource_outcome:paused?'paused':'failed',...(verified && {resource_receipt:verified}),
      error:{...e.publicError(),message:notice,stage}};
  }
  // A disconnect revokes live work, not the obligation to settle its status.
  // The generation/revision CAS cannot overwrite Stop, a newer claim or a
  // terminal result. No proof, tool call or model work is replayed here.
  await assertAssistantRecoveryActive(scope);
  if (signal.aborted) {
    await setUserMessageStatus(actionId,'paused',0,undefined,undefined,scope.turnId);
    throw new ScreenError('unknown_outcome');
  }
  // Commit the normal answer and any verified save notice together before acknowledging completion.
  const rows = [];
  if (notice) rows.push({...address,log_type:'system',level:'info',message:notice,
    details:{source:'resource_tool',response_type:'operational_notice',user_log_id:actionId,
      ...(delivery.resource_receipt && {event:'resource_receipt'})}});
  if (delivery.resource_outcome === 'completed' && delivery.assistant_response) rows.push(answerLog(delivery.assistant_response));
  const {error} = await supabaseAdmin.from('instance_logs').insert(rows.length === 1 ? rows[0] : rows);
  if (error) throw Error('Ask history not confirmed');
  if (delivery.resource_outcome === 'completed') await complete();
  else if (!await setUserMessageStatus(actionId,delivery.resource_outcome,0,undefined,undefined,scope.turnId)) {
    throw Error('Ask completion not confirmed');
  }
  return delivery;
}

export function requestBoundAsk(request:Request, input:LiveAsk):Response {
  const stop = new AbortController();
  const { standby } = input;
  const signal = AbortSignal.any([request.signal,stop.signal,AbortSignal.timeout(standby
    ? Math.max(1,standby.requestDeadline - Date.now() - 20_000) : 720_000)]);
  const run_id = standby?.run.runId ?? crypto.randomUUID();
  const identity = {instance_id:input.instanceId,user_log_id:input.actionId};
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (type:string, fields:object) => controller.enqueue(encoder.encode(
        `event: ${type}\ndata: ${JSON.stringify({type,run_id,...identity,...fields})}\n\n`));
      const heartbeat = setInterval(()=>controller.enqueue(encoder.encode(': keep-alive\n\n')),15000);
      const close = () => {
        clearInterval(heartbeat);
        signal.removeEventListener('abort', close);
        if (!stop.signal.aborted) controller.close();
      };
      if (signal.aborted) close();
      else {
        signal.addEventListener('abort',close,{once:true});
        send('accepted',{success:true});
      }
      // Disconnect closes SSE and revokes delegated work immediately. For
      // ordinary work allow the already running batch to checkpoint, not a
      // second HTTP inference. Enter the workflow before the platform cutoff.
      const revoke = new AbortController();
      let protectedTurn = !!input.context;
      const onDisconnect = () => { if (protectedTurn) revoke.abort(); };
      signal.addEventListener('abort',onDisconnect,{once:true});
      const live = standby && {
        detached: () => signal.aborted || Date.now() >= standby.requestDeadline - 150_000,
        protect: () => { protectedTurn = true; if (signal.aborted) revoke.abort(); },
      };
      if (signal.aborted) onDisconnect();
      const execution = standby ? AbortSignal.any([revoke.signal,
        AbortSignal.timeout(Math.max(1,standby.requestDeadline - Date.now() - 10_000))]) : signal;
      const work = executeLiveAsk(request,input,execution,live).then(delivery => {
        if (signal.aborted) return;
        if ('released' in delivery) {
          send('continuing',{success:false,execution_status:'continuing',error:{code:'ASSISTANT_WORKFLOW_CONTINUING',
            message:'The assistant is continuing in the background.'}});
        } else if (!delivery.resource_outcome || delivery.resource_outcome === 'completed') {
          send('completed',{success:true,data:{...identity,execution_status:'conversation_completed',...delivery}});
        } else send(delivery.resource_outcome === 'paused' ? 'paused' : 'error',
          {success:false,execution_status:delivery.resource_outcome,...delivery});
      }, () => {
        if (!signal.aborted) send('unconfirmed',{success:false,execution_status:'unconfirmed',
          error:{code:'ASSISTANT_STATUS_UNAVAILABLE',message:'Check the original conversation and revision history before retrying.'}});
      }).finally(async () => {
        signal.removeEventListener('abort',onDisconnect);
        if (!signal.aborted) close();
        // Only the initial standby sleep is outstanding before this deadline.
        // Never retry an ambiguous wake or use it to interrupt provider waits.
        if (standby && Date.now() < standby.requestDeadline) {
          try { await standby.run.wakeUp(); } catch { /* Durable deadline will check the same action. */ }
        }
      });
      if (standby) {
        try { after(() => work); } catch { /* No Next request scope in offline transports. */ }
      }
    },
    cancel(){stop.abort();},
  });
  return new Response(body,{headers:{'Content-Type':'text/event-stream','Cache-Control':'private, no-store, no-transform',
    'X-Assistant-Stream-Version':'1','X-Workflow-Run-Id':run_id}});
}