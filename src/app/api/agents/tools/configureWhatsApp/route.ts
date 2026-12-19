import { authenticateSetupUser, readChannelSetupBody, channelSetupFailure } from '@/lib/billing/channel-setup-access';
import { configureWhatsAppCore, configureWhatsAppSchema } from './core';

export async function POST(request: Request) {
  try {
    const userId = await authenticateSetupUser(request);
    const body = configureWhatsAppSchema.parse(await readChannelSetupBody(request));
    const result = await configureWhatsAppCore(body, userId);
    return Response.json(result, { status: result.success ? 200 : 400, headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) { return channelSetupFailure(error); }
}
