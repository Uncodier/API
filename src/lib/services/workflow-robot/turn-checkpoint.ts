import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import type { WorkflowToolExecution } from './execution-tracker';
import type { WorkflowPlanResult } from './plan-result';

export interface WorkflowTurnPayload {
  messages: any[];
  executions: WorkflowToolExecution[];
  turns: number;
  lastText: string;
  result?: WorkflowPlanResult;
  sandboxId?: string;
  stopReason?: 'credit_exhausted' | 'plan_context_overflow' | 'provider_rejected';
}
type Settled = 'ready' | 'reported';
export interface WorkflowTurnCheckpoint {
  stepId: string;
  phase: 'running' | Settled;
  binding: string;
  version: number;
  payload: WorkflowTurnPayload | null;
  resumeAuthorized?: boolean;
}
const DOMAIN = 'makinari/ordinary-workflow/turn-checkpoint/v1';
const MAX_CIPHERTEXT_BYTES = 32 * 1024 * 1024;
const invalid = () => new Error('Workflow checkpoint unavailable or invalid');
const versioned = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0;
function key() {
  const secret = process.env.ENCRYPTION_KEY;
  if (!secret || Buffer.byteLength(secret.trim()) < 32) throw invalid();
  return createHash('sha256').update(DOMAIN).update('\0').update(secret).digest();
}
function aad(plan: string, step: string, binding: string, version: number, phase: Settled) {
  return Buffer.from(JSON.stringify([DOMAIN, plan, step, binding, version, phase]));
}
function validPayload(p: any, phase: Settled): p is WorkflowTurnPayload {
  return p && Array.isArray(p.messages) && p.messages.length > 0 && Array.isArray(p.executions) &&
    (p.stopReason === undefined || (phase === 'ready' && ['credit_exhausted','plan_context_overflow','provider_rejected'].includes(p.stopReason))) &&
    (p.sandboxId === undefined || (typeof p.sandboxId === 'string' && p.sandboxId.length > 0 && p.sandboxId.length <= 255)) &&
    Number.isSafeInteger(p.turns) && p.turns >= (phase === 'ready' ? 0 : 1) && typeof p.lastText === 'string' && (phase === 'ready' ? p.result === undefined
      : p.result && ['completed','failed','skipped'].includes(p.result.status));
}
// The transport, SDK and public step projection never receive a plaintext transcript.
function seal(payload: WorkflowTurnPayload, associated: Buffer, phase: Settled) {
  if (!validPayload(payload, phase)) throw invalid();
  const material = key();
  try {
    const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
    if (Math.ceil(bytes.length / 3) * 4 + 45 > MAX_CIPHERTEXT_BYTES) throw invalid();
    const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', material, nonce);
    cipher.setAAD(associated);
    const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
    return ['v1',nonce.toString('base64'),cipher.getAuthTag().toString('base64'),encrypted.toString('base64')].join('.');
  } catch { throw invalid(); } finally { material.fill(0); }
}
function open(value: unknown, associated: Buffer, phase: Settled): WorkflowTurnPayload {
  const material = key();
  try {
    if (typeof value !== 'string' || value.length > MAX_CIPHERTEXT_BYTES) throw invalid();
    const [format, iv, tag, body, extra] = value.split('.');
    if (format !== 'v1' || iv?.length !== 16 || tag?.length !== 24 || !body || extra !== undefined) throw invalid();
    const decipher = createDecipheriv('aes-256-gcm', material, Buffer.from(iv,'base64'), { authTagLength: 16 });
    decipher.setAAD(associated); decipher.setAuthTag(Buffer.from(tag,'base64'));
    const payload = JSON.parse(Buffer.concat([decipher.update(Buffer.from(body,'base64')),decipher.final()]).toString('utf8'));
    if (!validPayload(payload, phase)) throw invalid();
    return payload;
  } catch { throw invalid(); } finally { material.fill(0); }
}

async function rpc(name: string, args: Record<string, unknown>) {
  try {
    const { data, error } = await supabaseAdmin.rpc(name, args);
    if (error) throw invalid();
    return data;
  } catch { throw invalid(); } // DB/decoder errors can contain arguments. Never attach their bodies.
}
function checkpoint(plan: string, token: string, op: string, step: string|null, version: number|null = null,
  binding: string|null = null, ciphertext: string|null = null, stopReason: string|null = null) {
  return rpc('workflow_turn_checkpoint', { p_plan:plan, p_token:token, p_op:op, p_step:step,
    p_version:version, p_binding:binding, p_ciphertext:ciphertext, p_stop_reason:stopReason });
}
async function read(plan: string, token: string, step: string|null): Promise<WorkflowTurnCheckpoint|null> {
  const row = await checkpoint(plan,token,'read',step);
  if (row === null) return null;
  if (!row || !versioned(row.version) || typeof row.step_id !== 'string' || !row.step_id ||
      (step !== null && row.step_id !== step) || typeof row.binding !== 'string' || !/^[\da-f]{64}$/.test(row.binding) ||
      !['ready','running','reported'].includes(row.phase)) throw invalid();
  const payload = row.phase === 'running' ? null : open(row.ciphertext,aad(plan,row.step_id,row.binding,row.version,row.phase),row.phase);
  if ((payload?.stopReason ?? null) !== (row.stop_reason ?? null) || (row.resume_authorized === true && !payload?.stopReason)) throw invalid();
  return { phase:row.phase, version:row.version, stepId:row.step_id, binding:row.binding, payload,
    ...(row.resume_authorized === true && { resumeAuthorized: true }) };
}
export const readActiveWorkflowTurn = (plan: string, token: string) => read(plan,token,null);
export const readTurnCheckpoint = (plan: string, token: string, step: string) => read(plan,token,step);
export async function beginWorkflowTurn(plan: string, token: string, step: string, version: number, binding: string) {
  // Reject missing encryption configuration before the first paid/tool dispatch.
  key().fill(0);
  const next = await checkpoint(plan,token,'begin',step,version,binding);
  if (next !== version+1) throw invalid();
  return version+1;
}
export async function settleWorkflowTurn(plan: string, token: string, step: string, version: number, binding: string,
  phase: Settled, payload: WorkflowTurnPayload) {
  const ciphertext = seal(payload, aad(plan,step,binding,version+1,phase), phase);
  const next = await checkpoint(plan,token,phase,step,version,binding,ciphertext,payload.stopReason);
  if (next !== version+1) throw invalid();
  return version+1;
}
export async function clearWorkflowTurn(plan: string, token: string, step: string, version: number) {
  if (await checkpoint(plan,token,'clear',step,version) !== true) throw invalid();
}
export type WorkflowPlanPatch = { status?: string; steps?: any[]; started_at?: string; completed_at?: string|null;
  steps_completed?: number; progress_percentage?: number; active_sandbox_id?: string; stop_reason?: string };
export async function patchWorkflowPlan(plan: string, token: string, revision: string, patch: WorkflowPlanPatch) {
  const next = await rpc('patch_claimed_workflow_plan', { p_plan:plan, p_token:token, p_revision:revision, p_patch:patch });
  if (typeof next !== 'string' || !Number.isFinite(Date.parse(next)) || next === revision) throw invalid();
  return next;
}

export async function prepareExplicitWorkflowResume(plan: string): Promise<boolean> {
  const answer = await rpc('prepare_explicit_workflow_resume', { p_plan:plan });
  if (typeof answer !== 'boolean') throw invalid();
  return answer;
}