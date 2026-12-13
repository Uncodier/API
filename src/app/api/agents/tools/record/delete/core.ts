import { z } from 'zod';

// The durable tool host has no user JWT. It may propose a target but cannot
// authorize deletion, dispatch a delete event, or report a successful effect.
export async function deleteRecordCore(params: unknown) {
  const { record_id, site_id } = z.object({ record_id: z.string().uuid(), site_id: z.string().uuid(), actor_id: z.string().uuid() }).parse(params);
  return { success: false as const, executed: false, code: 'RECORD_TRASH_CONFIRMATION_REQUIRED', record_id,
    confirmation: `Confirm trash ${record_id.toLowerCase()} in ${site_id.toLowerCase()}`,
    message: 'Nothing was moved. Show the exact confirmation to the user; only a new signed-in Ask message can perform this action.' };
}
