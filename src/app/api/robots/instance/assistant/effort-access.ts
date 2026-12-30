import { assistantUserDatabase } from '@/lib/security/assistant-instance-access';

/** After interactive session and site admission, use the actor's existing grants. */
export async function effortAccessStatus(request: Request, siteId: string, userId: string): Promise<200 | 403 | 503> {
  const db = assistantUserDatabase(request);
  const [grant, screen] = await Promise.all([
    db.rpc('user_can', { p_site_id: siteId, p_command: 'update' }),
    db.rpc('read_workspace_screen_scope', { p_site_id: siteId }),
  ]);
  if (grant.error || screen.error) return 503;
  const access = screen.data;
  if (grant.data !== true || access?.actor_id !== userId || access.site_id !== siteId ||
      access.location_restricted !== false || !Array.isArray(access.blocked_screens) ||
      (!['owner', 'admin'].includes(access.role) && access.blocked_screens.includes('aiWorkspace'))) return 403;
  return 200;
}