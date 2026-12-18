import { redactRecoveryDiagnosticText } from './assistant-recovery-context';

/** Project a report field before persistence. Redact before truncating (a
 * prefix can cut off URL userinfo or part of a secret). PostgreSQL JSON/text
 * cannot store NUL or a lone surrogate. The existing caps are UTF-16 units. */
export function safePlanReportText(value: unknown, limit: number, singleLine = false): string {
  if (typeof value !== 'string') return '';
  const safe = redactRecoveryDiagnosticText(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').toWellFormed();
  const text = (singleLine ? safe.replace(/[\r\n\t]/g, ' ') : safe).trim();
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
}

/** Only these fields belong in shared plan_result logs. Discard narration,
 * invalid shapes and extra model keys instead of trying to sanitize them. */
export function projectPlanReportArgs(args: any): Record<string, string> {
  switch (args?.status) {
    case 'cancelled': return { status:'cancelled' };
    case 'completed': case 'failed': case 'paused':
      return { status:args.status, summary:safePlanReportText(args.summary, 16_000) };
    case 'needs_input': return { status:args.status, question:safePlanReportText(args.question, 4_000) };
    default: return { status:'invalid' };
  }
}