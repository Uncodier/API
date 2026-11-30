/** Recovery and inactive executions must never produce abandoned-worker replies. */
export function hasDeliverableGearResult(result: {
  success?: boolean; execution_status?: unknown; assistant_response?: string;
}): boolean {
  return result.success !== false && !!result.assistant_response &&
    !['paused', 'stopped', 'cancelled', 'superseded', 'already_completed', 'continuing', 'exhausted', 'failed']
      .includes(String(result.execution_status ?? ''));
}