import { supabaseAdmin } from '@/lib/database/supabase-client';
import { decryptToken } from '@/lib/utils/token-decryption';

async function storedToken(siteId: string): Promise<unknown> {
  const { data, error } = await supabaseAdmin.from('secure_tokens').select('*')
    .eq('site_id', siteId).eq('token_type', 'twilio_whatsapp').maybeSingle();
  if (error || !data) {
    // Retain the legacy server-to-server lookup for previously configured sites.
    const origin = process.env.NEXT_PUBLIC_ORIGIN || process.env.VERCEL_URL || 'http://localhost:3000';
    const response = await fetch(new URL('/api/secure-tokens/decrypt', origin).toString(), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ site_id: siteId, token_type: 'twilio_whatsapp' }),
    });
    const result = await response.json();
    if (!response.ok || !result.success) return null;
    const value = result.data?.tokenValue;
    return typeof value === 'string' ? JSON.parse(value) : value;
  }
  const encrypted = data.encrypted_value || [data.value, data.token_value]
    .find(value => typeof value === 'string' && value.includes(':'));
  if (!encrypted) return null;
  const value = decryptToken(encrypted);
  if (!value) return null;
  if (Object.prototype.hasOwnProperty.call(data, 'last_used')) {
    await supabaseAdmin.from('secure_tokens').update({ last_used: new Date().toISOString() }).eq('id', data.id);
  }
  try { return JSON.parse(value); } catch { return value; }
}

/** Credential lookup only. Site send and template callers enforce admission;
 * Gear owns a separate authenticated reply path. Never log channel secrets. */
export async function getLegacyWhatsAppConfig(siteId: string): Promise<{
  phoneNumberId: string; accessToken: string; fromNumber: string; messagingServiceSid?: string;
}> {
  if (!siteId) throw new Error('Site ID is required');
  const token = await storedToken(siteId).catch(() => null);
  const { data, error } = await supabaseAdmin.from('settings').select('channels').eq('site_id', siteId).single();
  const channel = data?.channels?.whatsapp;
  const accessToken = token ? String(token) : channel?.access_token;
  if (error || !channel?.account_sid || !accessToken) throw new Error('WhatsApp not configured in settings');
  return {
    phoneNumberId: channel.account_sid as string, accessToken: accessToken as string,
    fromNumber: (channel.existingNumber || channel.from_number) as string,
    messagingServiceSid: (channel.messaging_service_sid || undefined) as string | undefined,
  };
}
