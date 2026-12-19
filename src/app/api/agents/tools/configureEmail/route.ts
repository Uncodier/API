import { authenticateSetupUser, readChannelSetupBody, channelSetupFailure } from '@/lib/billing/channel-setup-access';
import { configureEmailCore, configureEmailSchema } from './core';

export async function POST(request: Request) {
  try {
    const userId = await authenticateSetupUser(request);
    const body = configureEmailSchema.parse(await readChannelSetupBody(request));
    const result = await configureEmailCore(body, userId);
    return Response.json(result, { status: result.success ? 200 : 400, headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) { return channelSetupFailure(error); }
}
