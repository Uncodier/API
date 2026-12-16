/** Workflow-local budget per logical step and execution batch, not a lifetime quota.
 * A still-incomplete step gets one separate reporting turn after these work turns. */
export const PLAN_WORK_TURNS = 100;