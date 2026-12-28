import { parseRecoverySnapshot } from './assistant-recovery-schema';

/** A permission to use plan tools is not a start receipt. The database must
 * still fence plan admission and verify the exact revision before settlement. */
export function queueCheckpoint(details: Record<string, unknown>) {
  if (details.status !== 'running' || details.prompt_source !== 'assistant_route' || details.execution_mode !== 'direct' ||
      (details.plan_control_session != null && details.plan_control_session !== true) ||
      ['instance_node_id','plan_id','step_id','requirement_id','gear_independent_turn','ask_linked_record_ids'].some(k => details[k] != null)) return;
  try {
    const snapshot = parseRecoverySnapshot(details.assistant_recovery);
    const host = snapshot.execution;
    if (snapshot.inFlight || snapshot.inFlightKind || snapshot.requestHandoff || snapshot.respawnCount !== 0 || snapshot.lease_token || snapshot.stepRetry ||
        snapshot.settledRecovery || snapshot.settledTurnPending || snapshot.conversationOnly || snapshot.continuation ||
        snapshot.waitingPlanId || snapshot.retryNotBefore || snapshot.restrictedTurnEvidence || snapshot.uncertainToolEffect || snapshot.interruptionContext ||
        Object.values(snapshot.searches ?? {}).includes('started') || snapshot.toolObservations?.some(o => o.outcome !== 'returned') ||
        host.executionMode !== 'direct' || !['background','interactive'].includes(host.callerSource ?? '') || host.agentType || host.instanceNodeId ||
        host.resumePlanId || host.connectorIdHint || host.userPhone || host.approvedImport || host.toolOverrides || host.customTools.length ||
        host.useSdkTools || (host.expectedResultsAmount ?? 1) !== 1) return;
    if (details.plan_control_session && (host.callerSource !== 'interactive' || !host.catalogUserSession)) return;
    return snapshot.revision;
  } catch { return; }
}