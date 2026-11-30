/** Host-written admission metadata, never a model argument or a client permission.
 * Call only after validating the exact trusted action and its actor/site/instance.
 */
export function isIndependentGearAction(details: Record<string, unknown> | null | undefined): boolean {
  const recovery = details?.assistant_recovery as { execution?: { agentType?: unknown; executionMode?: unknown } } | undefined;
  return details?.gear_independent_turn === true && recovery?.execution?.agentType === 'gear' &&
    recovery.execution.executionMode === 'direct';
}