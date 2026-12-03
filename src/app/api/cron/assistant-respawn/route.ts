import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import {
  countRecentRespawns,
  evaluateInstanceStall,
  LOOKBACK_MS,
  spawnSilentContinueWorkflow,
} from '@/lib/services/robot-instance/assistant-respawn';
import { isRespawnManagedPlan, isWorkflowManagedPlan } from '@/lib/services/workflow-robot/plan-ownership';
import { withCronObservation } from '@/lib/status/cron-observation';
import { readStallTail } from './stall-tail';
import { MAX_RESPAWNS } from '@/lib/services/robot-instance/assistant-respawn-policy';
import { recoverIndependentGearActions } from './independent-gear';

export const maxDuration = 300;
export const dynamic = 'force-dynamic';

const STALL_LOG_TYPES = ['user_action', 'agent_action', 'thinking', 'tool_call', 'infrastructure'];

async function runCron(req: Request) {
  const authHeader = req.headers.get('authorization');
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || authHeader !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const nowMs = Date.now();
  const since = new Date(nowMs - LOOKBACK_MS).toISOString();

  const [recent, stranded, independent] = await Promise.all([supabaseAdmin
    .from('instance_logs')
    .select('instance_id')
    .in('log_type', STALL_LOG_TYPES)
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(2000),
    // A blocked turn must not disappear merely because the 30-minute log window elapsed.
    supabaseAdmin.from('instance_logs').select('instance_id')
      .eq('log_type', 'user_action').eq('trusted_user_action', true)
      .eq('details->>status', 'running').eq('details->assistant_recovery->>inFlight', 'true')
      .gte('created_at', new Date(nowMs - 24 * 60 * 60 * 1000).toISOString())
      .order('created_at', { ascending: false }).limit(200),
    recoverIndependentGearActions(nowMs).then(results => ({ results, error: null }),
      () => ({ results: [], error: { message: 'Independent Gear recovery lookup failed' } })),
  ]);
  const error = recent.error || stranded.error || independent.error;

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  const activeInstanceIds = Array.from(new Set([...(recent.data || []), ...(stranded.data || [])]
    .map((log) => log.instance_id).filter(Boolean)));
  const results: Array<{ instance_id: string; user_message_log_id?: string; status: string }> = [...independent.results];

  for (const instanceId of activeInstanceIds) {
    try {
      // A tail of tool logs is not authorization to resume a stopped/old task.
      const { data: action, error: actionError } = await supabaseAdmin
        .from('instance_logs').select(
          `id,site_id,user_id,status:details->>status,gear_marker:details->gear_independent_turn,
          version:details->assistant_recovery->version,in_flight:details->assistant_recovery->inFlight,
          activity:details->assistant_recovery->>lastActivityAt,kind:details->assistant_recovery->>inFlightKind,
           revision:details->assistant_recovery->>revision,tries:details->assistant_recovery->respawnCount,
           catalog:details->assistant_recovery->execution->catalogUserSession,connector:details->assistant_recovery->execution->>connectorIdHint,
           caller:details->assistant_recovery->execution->>callerSource,
          conversation_only:details->assistant_recovery->conversationOnly,node_id:details->assistant_recovery->execution->>instanceNodeId,
          agent_type:details->assistant_recovery->execution->>agentType,mode:details->assistant_recovery->execution->>executionMode`
        )
        .eq('instance_id', instanceId).eq('log_type', 'user_action')
        .eq('trusted_user_action', true).order('created_at', { ascending: false }).order('id', { ascending: false })
        .limit(1).maybeSingle();
      if (actionError || !action?.id || !action.site_id || !action.user_id
        || action.status !== 'running' || action.version !== 1) {
        results.push({ instance_id: instanceId, status: 'skipped_no_active_checkpoint' });
        continue;
      }
      // Already enumerated independently; never evaluate it against sibling logs.
      if (action.gear_marker === true && action.agent_type === 'gear' && action.mode === 'direct') continue;

      const logs = await readStallTail(instanceId, STALL_LOG_TYPES, action.in_flight === true);
      if (!logs?.length) continue;

      const recentRespawnCount = await countRecentRespawns(instanceId);
      const decision = evaluateInstanceStall({
        logs,
        nowMs,
        recentRespawnCount,
        inFlight: action.in_flight === true,
        lastActivityAt: action.activity ?? undefined,
      });

      // The rolling instance cap (also used on count lookup errors) is not
      // evidence of exhaustion. Only the action's persisted generation is.
      const pauseCandidate = action.in_flight === true && action.kind === 'turn' && !action.node_id && action.revision
        && ((action.caller === 'interactive' && (action.catalog === true || action.connector)) ||
          (typeof action.tries === 'number' && action.tries >= MAX_RESPAWNS));
      if (decision !== 'respawn' && !(pauseCandidate && decision === 'max_respawns_reached')) {
        results.push({ instance_id: instanceId, status: decision });
        continue;
      }

      const { data: activePlan, error: activePlanError } = await supabaseAdmin
        .from('instance_plans')
        .select('metadata')
        .eq('instance_id', instanceId)
        .eq('site_id', action.site_id)
        .in('status', ['pending', 'in_progress', 'active', 'paused'])
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (activePlanError) {
        results.push({ instance_id: instanceId, status: 'skipped_plan_lookup_error' });
        continue;
      }
      const conversationOnly = isRespawnManagedPlan(activePlan) && !isWorkflowManagedPlan(activePlan)
        && !action.node_id
        && (action.kind === 'turn' || action.conversation_only === true);
      if (isRespawnManagedPlan(activePlan) && !conversationOnly) {
        results.push({ instance_id: instanceId, status: 'skipped_workflow_managed' });
        continue;
      }

      if (pauseCandidate) {
        const { data: outcome, error } = await supabaseAdmin.rpc('pause_stalled_assistant_turn', {
          p_action: action.id, p_instance: instanceId, p_site: action.site_id, p_user: action.user_id, p_revision: action.revision,
        });
        results.push({ instance_id: instanceId, status: !error && ['paused_session_required', 'paused_recovery_limit', 'skipped_changed_checkpoint'].includes(outcome)
          ? outcome : 'recovery_check_failed' });
        continue;
      }

      console.log(`[CronAssistantRespawn] Stall detected for instance ${instanceId}. Respawning (${recentRespawnCount + 1})`);
      const spawned = await spawnSilentContinueWorkflow({
        instanceId,
        siteId: action.site_id,
        userId: action.user_id,
        userMessageLogId: action.id,
      }, { allowStaleInFlight: true, ...(conversationOnly ? { conversationOnly: true } : {}) });

      results.push({ instance_id: instanceId, status: spawned ? 'respawned' : 'skipped_unsafe_checkpoint' });
    } catch (err: any) {
      console.error(`[CronAssistantRespawn] Recovery check failed for instance ${instanceId}`);
      results.push({ instance_id: instanceId, status: 'recovery_check_failed' });
    }
  }

  return NextResponse.json({ message: `Processed ${results.length} active instances`, results });
}

export const GET = withCronObservation('assistant-respawn', runCron);
