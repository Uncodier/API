import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { assistantUserDatabase } from '@/lib/security/assistant-instance-access';
import { PendingSendError, sendPendingWorkNow } from '@/lib/services/robot-instance/pending-send-now';

export const maxDuration = 60;
export const dynamic = 'force-dynamic';

const uuid = z.string().length(36).uuid().transform(id => id.toLowerCase());
const input = z.object({ pending_id: uuid, instance_id: uuid, user_log_id: uuid.optional() }).strict();
const headers = { 'Cache-Control': 'private, no-store' };
const failure = (status: number, message: string) => NextResponse.json({ success: false, error: { message } }, { status, headers });

export async function POST(request: NextRequest) {
  try {
    const bearer = request.headers.get('authorization');
    if (!bearer?.startsWith('Bearer ') || request.headers.has('x-api-key')) return failure(401, 'A signed-in user session is required.');
    const db = assistantUserDatabase(request);
    const { data: { user }, error } = await db.auth.getUser(bearer.slice(7));
    if (error || !user || user.role !== 'authenticated' || user.is_anonymous !== false || !uuid.safeParse(user.id).success) {
      return failure(401, 'A signed-in user session is required.');
    }
    const body = input.safeParse(await request.json().catch(() => null));
    if (!body.success) return failure(400, 'Provide the exact pending and instance IDs, and optionally the current turn ID.');
    const { instance_id, pending_id, user_log_id } = body.data;
    const data = await sendPendingWorkNow(db, user.id, instance_id, pending_id, user_log_id);
    return NextResponse.json({ success: true, data }, { headers });
  } catch (error) {
    const outcome = error instanceof PendingSendError ? error : new PendingSendError('unconfirmed');
    return failure(outcome.status, outcome.message);
  }
}
