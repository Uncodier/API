import { v5 } from 'uuid';
import { supabaseAdmin } from '@/lib/database/supabase-server';

/** Called only after signature, operator-owned sender/site binding, current
 * default-channel admission and the provider claim. Do not reuse an arbitrary
 * visitor/lead conversation, transcribe media, or trigger an agent. */
export async function saveMetaHistory(message: { id: string; type: string; text?: { body?: unknown } },
  from: string, numberId: string, siteId: string) {
  const threadId = v5(JSON.stringify(['meta-inbound-thread/v1', siteId, numberId, from]), v5.URL);
  const messageId = v5(JSON.stringify(['meta-inbound-message/v1', siteId, numberId, from, message.id]), v5.URL);
  const content = message.type === 'text' && typeof message.text?.body === 'string' ? message.text.body : `[${message.type}]`;
  const source = 'meta_whatsapp_inbound';
  const db = supabaseAdmin;
  const thread = await db.from('conversations').upsert({ id: threadId, site_id: siteId, channel: 'whatsapp',
    status: 'active', title: 'Incoming WhatsApp messages', custom_data: { source, number_id: numberId, whatsapp_phone: from } },
  { onConflict: 'id', ignoreDuplicates: true });
  if (thread.error) throw new Error('Could not save incoming conversation');
  const scope = await db.from('conversations').select('id').eq('id', threadId).eq('site_id', siteId)
    .eq('channel', 'whatsapp').eq('custom_data->>source', source).eq('custom_data->>number_id', numberId)
    .eq('custom_data->>whatsapp_phone', from).maybeSingle();
  if (scope.error || !scope.data) throw new Error('Incoming conversation scope unavailable');
  const saved = await db.from('messages').upsert({ id: messageId, conversation_id: threadId, role: 'user', content,
    custom_data: { source, whatsapp_message_id: message.id, automation_suppressed: true } },
  { onConflict: 'id', ignoreDuplicates: true });
  if (saved.error) throw new Error('Could not save incoming message');
  const row = await db.from('messages').select('content,custom_data').eq('id', messageId).eq('conversation_id', threadId)
    .eq('role', 'user').maybeSingle();
  if (row.error || row.data?.content !== content || row.data?.custom_data?.source !== source
    || row.data?.custom_data?.whatsapp_message_id !== message.id) throw new Error('Incoming message scope unavailable');
  return { success: true };
}
