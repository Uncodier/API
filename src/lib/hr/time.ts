import { z } from 'zod';

const id = z.string().uuid().transform(value => value.toLowerCase());
// Preserve PostgreSQL microseconds: converting a queue cursor to a JS Date
// and back could skip requests with adjacent timestamps in the same millisecond.
const instant = z.string().max(32)
  .regex(/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d(?::\d\d)?)$/)
  .transform(value => value.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00'))
  .pipe(z.string().datetime({ offset: true }).refine(value => !value.startsWith('0000') && Number.isFinite(Date.parse(value))));
const reason = z.string().trim().min(1).max(500);
const status = z.enum(['pending', 'approved', 'rejected', 'pending_adjustment']);

export const timeTools = {
  hr_attendance: {
    description: 'Count open shifts or punches on bounded pages. Use the private Attendance screen for individual times. This tool cannot clock anyone in or out.',
    readActions: ['open_shifts', 'employee_punches'],
    actions: {
      open_shifts: z.object({
        location_id: id.optional(),
        offset: z.number().int().min(0).max(1000000).default(0),
      }).strict(),
      employee_punches: z.object({
        employee_id: id,
        offset: z.number().int().min(0).max(2000000).default(0),
      }).strict(),
    },
  },
  hr_corrections: {
    description: 'Count correction requests on a page, propose a change to a known punch, or independently review a specified pending correction. A request does not rewrite the punch. An approval may result in pending_adjustment for closed payroll.',
    readActions: ['list'],
    actions: {
      list: z.object({
        location_id: id.optional(),
        status: status.optional(),
        cursor: z.object({ requested_at: instant, id }).strict().optional(),
      }).strict(),
      request: z.object({
        punch_id: id,
        proposed_at: instant,
        reason,
        request_id: id.describe('Unique idempotency key; reuse for an exact retry.'),
      }).strict(),
      review: z.object({
        correction_id: id,
        decision: z.enum(['approved', 'rejected']),
        reason,
      }).strict(),
    },
  },
} as const;

const action = z.enum(['in', 'out']);
const timeZone = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_+./-]+$/);
const page = <Row extends z.ZodTypeAny>(row: Row, max: number) =>
  z.object({ rows: z.array(row).max(max), has_more: z.boolean() }).strict();
const correctionReceipt = z.object({ id, status }).strict();

// Match the bridge projections, not the canonical RPC receipts: never pass
// through request/review reasons, directory data, or punch evidence.
export const timeResults = {
  hr_attendance: {
    open_shifts: page(z.object({
      employee_id: id, location_id: id, opened_at: instant, time_zone: timeZone, punch_id: id.nullable(),
    }).strict(), 49),
    employee_punches: page(z.object({ id, action, recordedAt: instant, timeZone }).strict(), 20),
  },
  hr_corrections: {
    list: page(z.object({
      id, employeeId: id, locationId: id, punchId: id.nullable(), action,
      originalAt: instant.nullable(), proposedAt: instant, requestedAt: instant, status, canReview: z.boolean(),
    }).strict(), 25),
    request: correctionReceipt,
    review: correctionReceipt,
  },
} satisfies { [K in keyof typeof timeTools]: Record<keyof typeof timeTools[K]['actions'], z.ZodTypeAny> };