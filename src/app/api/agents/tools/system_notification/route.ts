import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { extractApiKeyCredential, isServiceApiKeyCredential } from '@/lib/security/api-key-credential';
import { listSystemNotificationCore, notifySystemNotificationCore } from './core';

const manualPosReport = z.object({
  action: z.literal('notify'),
  site_id: z.string().uuid(),
  team_member_email: z.string().max(254).email(),
  channels: z.tuple([z.literal('email')]),
  title: z.string().regex(/^POS sync error: [a-z_]{1,32}$/),
  message: z.string().max(16_384).startsWith('POS sync error report\nSource: Requested by a POS operator\n'),
}).strict();

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    if (request.headers.get('x-pos-manual-report') === '1') {
      if (!await isServiceApiKeyCredential(extractApiKeyCredential(request))) {
        return NextResponse.json({ success: false, error: 'Internal service required' }, { status: 403 });
      }
      const report = manualPosReport.safeParse(body);
      if (!report.success) {
        return NextResponse.json({ success: false, error: 'Invalid POS support report' }, { status: 400 });
      }
      const data = await notifySystemNotificationCore(report.data, 'pos-manual');
      return NextResponse.json({ success: true, data });
    }

    const { action, site_id, team_member_email, instance_id, message, title, channels, phone_number } = body;

    // Handle "list" action
    if (action === 'list') {
      const data = await listSystemNotificationCore(site_id);
      return NextResponse.json({
        success: true,
        data
      });
    }

    // Handle "notify" action (default)
    const data = await notifySystemNotificationCore({
      site_id,
      team_member_email,
      instance_id,
      message,
      title,
      channels,
      phone_number
    });

    return NextResponse.json({
      success: true,
      data
    });

  } catch (error: any) {
    console.error('Error in system_notification tool:', error);
    return NextResponse.json(
      { success: false, error: error.message || 'Internal server error' },
      { status: error.message?.includes('required') ? 400 : 500 }
    );
  }
}
