import { supabaseAdmin } from '@/lib/database/supabase-client';

export async function loadContextInstance(instanceId: string, orphanPlanId?: string) {
  let instanceResult = await supabaseAdmin
    .from('remote_instances')
    .select('*')
    .eq('id', instanceId)
    .single();
  const isRemoteInstance = !instanceResult.error && Boolean(instanceResult.data);
  if (instanceResult.error || !instanceResult.data) {
    if (orphanPlanId) throw new Error('Orphan instance unavailable');
    console.log(`[Workflow] Instance not found in remote_instances, checking robot_instances: ${instanceId}`);
    instanceResult = await supabaseAdmin
      .from('robot_instances')
      .select('*')
      .eq('id', instanceId)
      .single();
  }

  return { instanceResult, isRemoteInstance };
}
