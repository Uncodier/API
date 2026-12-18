import { NextResponse } from 'next/server';
import { z } from 'zod';
import { extractApiKeyCredential, isServiceApiKeyCredential } from '@/lib/security/api-key-credential';
import { BodyTooLargeError, readBoundedText } from '@/lib/security/request-body';
import { planReaderView } from './reader-view';

// These legacy raw adapters run privileged cores, unlike the authenticated
// authoring API. A site key, even one with write scope, is not runner authority.
export async function servicePlanWrite(request: Request, write: (input: unknown) => Promise<{ success: boolean; data?: Record<string, unknown> }>) {
  const reply = (body: unknown, status: number) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
  try {
    const credential = extractApiKeyCredential(request);
    if (!credential) return reply({ success: false, error: 'Authentication required' }, 401);
    if (!await isServiceApiKeyCredential(credential)) return reply({ success: false, error: 'Internal service required' }, 403);
    const body = JSON.parse(await readBoundedText(request, 256 * 1024));
    const { success, data } = await write(body);
    if (!success) return reply({ success:false,error:'Plan write not confirmed' },409);
    return reply(data ? { success:true, data:planReaderView(data) } : { success:true, message:'No changes to apply' }, 200);
  } catch (error) {
    if (error instanceof BodyTooLargeError) return reply({ success: false, error: 'Plan request too large' }, 413);
    if (error instanceof SyntaxError || error instanceof z.ZodError) return reply({ success: false, error: 'Invalid plan request' }, 400);
    return reply({ success: false, error: 'Plan write not confirmed' }, 409);
  }
}