import { supabaseAdmin } from '@/lib/database/supabase-client';
import { zavuFetch } from '../zavu/client';
import { dispatchMail } from './web-mail-queue';
import { failureCategory, mailAlert, providerId, receiptStatus, recipientHash, recordMail } from './web-mail-receipts';

type Due = { op: string; recipient: string; sender: string; provider: string | null; check_number: number };
type Message = { id?: string; senderId?: string; to?: string; status?: string; errorCode?: string;
  channel?: string; direction?: string; metadata?: { web_mail_id?: string } };
const get = <T>(path: string) => zavuFetch<T>(path, {
  method: 'GET', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(4000),
});

export function matchesReceipt(row: Due, message: Message) {
  if (message.channel !== 'email' || message.direction !== 'outbound' || message.senderId !== row.sender
    || !message.to || recipientHash(message.to) !== row.recipient || !providerId.safeParse(message.id).success) return false;
  const reference = message.metadata?.web_mail_id;
  return row.provider ? message.id === row.provider && (!reference || reference === row.op) : reference === row.op;
}

async function check(row: Due, recent: Message[]) {
  let resolved = false;
  try {
    if (row.sender !== process.env.TRANSACTIONAL_EMAIL_ZAVU_SENDER_ID?.trim()) return;
    let candidates = recent;
    if (row.provider && providerId.safeParse(row.provider).success) {
      const response = await get<{ message?: Message }>(`/messages/${encodeURIComponent(row.provider)}`);
      candidates = response.message ? [response.message] : [];
    }
    const matches = candidates.filter(message => matchesReceipt(row, message));
    if (matches.length !== 1) return;
    const message = matches[0];
    const state = receiptStatus(message.status);
    if (!state || !message.id) return;
    const saved = await recordMail(row.op, row.recipient, row.sender, message.id, state,
      state === 'failed' ? failureCategory(message.errorCode) : null);
    resolved = saved && ['delivered','read','failed'].includes(state);
  } finally {
    if (!resolved && row.check_number === 3) await mailAlert('unresolved');
    if (!resolved && row.check_number === 4) await mailAlert('review');
  }
}

export async function sweepMail() {
  const [waiting, due] = await Promise.all([
    supabaseAdmin.from('web_email_jobs').select('operation_id').is('started_at', null)
      .order('created_at').limit(2).abortSignal(AbortSignal.timeout(5000)),
    supabaseAdmin.rpc('due_web_email').abortSignal(AbortSignal.timeout(5000)),
  ]);
  if (waiting.error || due.error || !Array.isArray(due.data)) {
    await mailAlert('storage');
    throw new Error('Mail sweep unavailable');
  }
  const rows: Due[] = due.data;
  // Only never-claimed jobs can dispatch. Receipt checks never POST to Zavu.
  const recovery = Promise.all(waiting.data.map(row => dispatchMail(row.operation_id)));
  let recent: Message[] = [];
  let failed = false;
  if (rows.some(row => !row.provider)) {
    try { recent = (await get<{ items: Message[] }>('/messages?channel=email&limit=100')).items; }
    catch { failed = true; }
  }
  for (let i = 0; i < rows.length; i += 4) {
    const results = await Promise.allSettled(rows.slice(i, i + 4).map(row => check(row, recent)));
    if (results.some(result => result.status === 'rejected')) failed = true;
  }
  await recovery;
  if (failed) throw new Error('Mail reconciliation incomplete');
}