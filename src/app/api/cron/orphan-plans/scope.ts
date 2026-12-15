const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isPlanUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
export interface OrphanClaim { plan_id: string; site_id: string; instance_id: string; user_id: string; claim_id: string }
export function readClaim(value: any, target: string): OrphanClaim {
  if (!value || value.plan_id !== target || ![value.plan_id, value.site_id, value.instance_id, value.user_id, value.claim_id].every(isPlanUuid)) {
    throw new Error('Invalid orphan plan claim');
  }
  const { plan_id, site_id, instance_id, user_id, claim_id } = value;
  return { plan_id, site_id, instance_id, user_id, claim_id };
}

/** Host-owned diagnostic feedback, never permission to rerun a turn. */
export interface OrphanTurnFeedback {
  retryCount: number;
  failure: 'turn_interrupted' | 'execution_boundary' | 'provider_unavailable' | 'checkpoint_unavailable';
}
export class OrphanCheckpointError extends Error {
  constructor() { super('Orphan checkpoint unavailable'); this.name = 'OrphanCheckpointError'; }
}
