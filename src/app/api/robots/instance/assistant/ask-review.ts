import { assertAssistantRecoveryActive, type AssistantRecoveryScope } from '@/lib/services/robot-instance/assistant-recovery';
import { readRecovery, assertOwner, compareAndSwap, safeRecovery, ownedDetails, persistCheckpoint, readAssistantHistorySegment } from '@/lib/services/robot-instance/assistant-recovery-store';
import { RecoveryError } from '@/lib/services/robot-instance/assistant-recovery-schema';
import { assessCandidate, evidence, candidateText, feedbackRow, pendingReview, reviewMarker, type CandidateDecision, type Receipt } from './ask-objective';
import type { AssistantContext } from './types';

import { objectiveCheckpoint, objectiveSchema, type WorkingObjective } from '@/lib/services/robot-instance/working-objective';
import { redactRecoveryDiagnosticText } from '@/lib/services/robot-instance/assistant-recovery-context';
import { askInference } from './ask-inference';

async function owned(scope:AssistantRecoveryScope) {
  const active=await safeRecovery(()=>readRecovery(scope));
  const {snapshot}=active;
  assertOwner(scope,snapshot);
  if (!scope.turnId || !snapshot.inFlight || !snapshot.execution.askReview || snapshot.askDelivery ||
      snapshot.restrictedTurnEvidence || snapshot.uncertainToolEffect) throw new RecoveryError('inactive');
  return active;
}

/** Only the admitted request sets scope. Recent same-actor user messages can
 * resolve references, never issue a new instruction or confer authority. */
export async function prepareWorkingObjective(context:AssistantContext,signal?:AbortSignal):Promise<WorkingObjective> {
  const scope=context.recoveryScope!;
  const {snapshot,message}=await owned(scope);
  if (snapshot.execution.askReview!=='v2' || !message?.trim()) throw new RecoveryError('invalid_state');
  const request=redactRecoveryDiagnosticText(message);
  if (!request.trim() || request==='[truncated: oversized text omitted]' || request==='[data URI omitted]') throw new RecoveryError('invalid_state');
  if (snapshot.objective) {
    if (snapshot.objective.status!=='ready' || snapshot.objective.request!==request) throw new RecoveryError('in_flight');
    return snapshot.objective;
  }
  if (snapshot.history || snapshot.messages.some((row:any)=>row.role==='assistant' || row.role==='tool')) throw new RecoveryError('invalid_state');
  let eventId:string|undefined;
  const prior=context.priorAskRequests;
  const output=await askInference(context,'objective',{request,...(prior?.length && {prior})},async id=>{
    const active=await owned(scope);
    if (active.snapshot.objective || active.snapshot.revision!==snapshot.revision) throw new RecoveryError('conflict');
    await compareAndSwap(scope,active,{...snapshot,objective:{status:'running',eventId:id,request},lastActivityAt:new Date().toISOString()});
    eventId=id;
  },signal);
  const parsed=objectiveSchema.safeParse(output);
  if (!parsed.success || !eventId) throw new RecoveryError('invalid_state');
  const ready=objectiveCheckpoint.safeParse({...parsed.data,criteria:parsed.data.criteria.map(redactRecoveryDiagnosticText),status:'ready',request,eventId});
  if (!ready.success || ready.data.status!=='ready') throw new RecoveryError('invalid_state');
  const active=await owned(scope);
  if (active.snapshot.objective?.status!=='running' || active.snapshot.objective.eventId!==eventId) throw new RecoveryError('conflict');
  await persistCheckpoint(scope,active,ownedDetails(active,{...active.snapshot,objective:ready.data}));
  return ready.data;
}

type Result = Exclude<CandidateDecision,{kind:'review'}>;

/** Only a positive CAS permits a dispatch. A settled decision, by contrast,
 * may safely be reconciled by rereading the exact checkpoint post-image. */
async function reviewState(scope:AssistantRecoveryScope,key:string,eventId:string,localRevision?:string,decision?:Result,accepted=false) {
  const active=await owned(scope);
  const {snapshot}=active;
  const prior=snapshot.review;
  if (!localRevision && (!pendingReview(snapshot.messages) || (snapshot.messages.at(-1) as any).content!==key)) throw new RecoveryError('inactive');
  if (!decision) {
    if (localRevision && snapshot.revision!==localRevision) throw new RecoveryError('conflict');
    if (prior?.status==='running' || prior?.key===key) throw new RecoveryError('in_flight');
    await compareAndSwap(scope,active,{...snapshot,review:{key,eventId,status:'running'},lastActivityAt:new Date().toISOString()});
    return;
  }
  if (prior?.key!==key || prior.status!=='running' || prior.eventId!==eventId) throw new RecoveryError('conflict');
  // A private verdict belongs to this invocation. Retire the dispatch marker
  // without persisting any candidate, feedback or private references.
  const {review:_running,...next}=snapshot;
  if(localRevision)return persistCheckpoint(scope,active,ownedDetails(active,next));
  const review:NonNullable<typeof snapshot.review>=decision.kind==='continue' ? {key,eventId,status:'continue',feedback:decision.feedback}
    : {key,eventId,status:accepted?'accepted':'limited'};
  await persistCheckpoint(scope,active,ownedDetails(active,{...next,review}));
}

/** Only durable transport checkpoints a pending proposal. The authorized live
 * host supplies its receipts in memory; both use the same assessment and judge. */
export async function reviewCandidate(context:AssistantContext, rows:any[], signal?:AbortSignal,
  local?:{receipts:ReadonlyMap<string,Receipt>; authorize():Promise<void>}) {
  const pending = pendingReview(rows);
  const scope=context.recoveryScope!;
  const {snapshot,message}=await owned(scope);
  // Never reuse a paid verdict for different prose that happens to redact to
  // the same string. Keep the workflow's original row order and media refs.
  if (pending && (!pendingReview(snapshot.messages) || (snapshot.messages.at(-2) as any)?.content!==rows.at(-2)?.content)) {
    throw new RecoveryError('invalid_state');
  }
  const transcript = pending ? rows.slice(0,-1) : rows;
  const first=transcript.find(row=>row.role==='user')?.content;
  const legacy=typeof first==='string' ? first : Array.isArray(first)
    ? first.filter(part=>part?.type==='text').map(part=>part.text).join('\n') : context.initialMessage;
  const objective=snapshot.execution.askReview==='v2' ? snapshot.objective : legacy;
  if (typeof objective!=='string' && (objective?.status!=='ready' || !message || objective.request!==redactRecoveryDiagnosticText(message))) {
    throw new RecoveryError('invalid_state');
  }
  const pages:ReturnType<typeof evidence>[]=[];
  let head=snapshot.history;
  while (head) {
    signal?.throwIfAborted();
    const segment=await readAssistantHistorySegment(scope,head);
    pages.push(evidence(segment.rows));
    head=segment.previous ?? undefined;
  }
  pages.reverse();
  const assess=(verdict?:{output:unknown})=>assessCandidate(objective,transcript,verdict,pages,local?.receipts);
  let result=assess();
  if (pending && (local || result.kind!=='review' || rows.at(-1).content!==result.key || !pendingReview(snapshot.messages) ||
      (snapshot.messages.at(-1) as any).content!==result.key)) throw new RecoveryError('invalid_state');
  if (result.kind==='review' && (pending || local)) {
    const {key}=result;
    const state=snapshot.review;
    if (state?.status==='running') throw new RecoveryError('in_flight');
    if (state?.key!==key) {
      let eventId:string|undefined;
      await local?.authorize();
      const output=await askInference(context,'review',result.input,async id=>{
        await reviewState(scope,key,id,local && snapshot.revision);
        eventId=id;
      },signal,local && key);
      if (!eventId) throw new RecoveryError('invalid_state');
      await local?.authorize();
      result=assess({output});
      if (result.kind==='review') throw new RecoveryError('invalid_state');
      await reviewState(scope,key,eventId,local && snapshot.revision,result,result.kind==='finish' && result.text===candidateText(transcript.at(-1).content));
    } else if (state.status==='continue') {
      result={kind:'continue',feedback:state.feedback};
    } else if (state.status==='accepted') {
      const {outcome}=result.input;
      result={kind:'finish',text:candidateText(transcript.at(-1).content),
        outcome:outcome==='needs_input'?'needs_input':outcome==='blocked'||outcome==='partial'?'blocked':'satisfied'};
    } else {
      result=assess({output:null});
    }
  }
  if (result.kind === 'review') return {isDone:false,text:'',messages:[...transcript,reviewMarker(result.key)]};
  if (result.kind === 'continue') {
    const messages = [...transcript];
    // A judge is an actual newly settled inference. Store only the verified
    // observation, not synthetic assistant text, tool calls or suggestions.
    messages.push(feedbackRow(result.feedback));
    return {isDone:false,text:'',messages,...(pending && {reviewContinued:true})};
  }
  return {isDone:true,text:result.text,objectiveOutcome:result.outcome ?? 'satisfied' as const,
    messages:[...transcript.slice(0,-1),{role:'assistant',content:result.text}]};
}

export async function reviewDurableAnswer(context:AssistantContext, messages:any[], step?:any) {
  const scope=context.recoveryScope!;
  let result;
  try {
    result=await reviewCandidate(context,messages);
  } catch(error) {
    // A second admission is not a retry of the executor that produced the
    // candidate. Never run its tools again to recover a missing judge receipt.
    const { isInsufficientCreditsError } = await import('@/lib/services/billing/credit-exhaustion-message');
    if (isInsufficientCreditsError(error) || error instanceof RecoveryError) throw error;
    return {isDone:false,text:'',recoveryUnavailable:true,recoveryCode:'provider_unavailable'};
  }
  if (result.isDone) {
    const active=await owned(scope);
    await compareAndSwap(scope,active,{...active.snapshot,askDelivery:scope.turnId});
    await assertAssistantRecoveryActive(scope);
    const {createAssistantOnStepHandler} = await import('@/lib/services/robot-instance/assistant-logging');
    const log = createAssistantOnStepHandler(scope.instanceId,scope.siteId,scope.userId,'openrouter',
      undefined,undefined,context.executionOptions.requirement_id,undefined,{strict:true});
    await log({text:result.text,usage:step?.usage,model:context.executionOptions.ai_model});
  }
  return result;
}