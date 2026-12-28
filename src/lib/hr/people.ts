import { z } from 'zod';

const uuid = z.string().uuid();
const day = z.string().date().refine(value => !value.startsWith('0000'), 'Expected a calendar date.');
const status = z.enum(['active', 'upcoming', 'expired']);

// attendance_hr_roster expects the whole batch together for name/email conflict
// detection. This is one row; the shared tool owns the batch envelope.
const rosterRow = z.object({
  name: z.string().trim().min(1).max(160),
  email: z.string().trim().email().max(254).toLowerCase().nullable(),
  branch: uuid.nullable(),
}).strict();

const terms = {
  starts: day,
  ends: day.nullable().describe('Last effective day, or null for open-ended terms.'),
  rate: z.number().positive().max(10000000).multipleOf(0.0001),
  reason: z.string().trim().min(1).max(200),
};
const validDates = (row: { starts: string; ends: string | null }) => row.ends === null || row.ends >= row.starts;
const dateError = { path: ['ends'], message: 'End date cannot precede the start date.' };

export const peopleTools = {
  hr_employees: {
    description: 'Count matching employee directory entries on a page, or preflight and import an HR-only roster. Preflight the entire batch first. Import creates new employees, skips existing matches, and rolls back the entire batch on any other outcome. It does not grant attendance access.',
    readActions: ['list', 'roster_preflight'],
    actions: {
      list: z.object({
        search: z.string().trim().max(160).optional(),
        status: z.enum(['active', 'terminated', 'all']).optional(),
        offset: z.number().int().min(0).max(2000000).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }).strict(),
      roster_preflight: rosterRow,
      roster_import: rosterRow,
    },
  },
  hr_contracts: {
    description: 'Owner only. Count employment contracts or assign reviewed terms to an existing employee by ID. Explicit dates, rate and audit reason required. No signature delivery.',
    readActions: ['list'],
    actions: {
      list: z.object({
        status: z.enum(['all', ...status.options]).optional(),
        offset: z.number().int().min(0).max(1000000).optional(),
      }).strict(),
      assign_template: z.object({
        template_id: uuid,
        employee_id: uuid,
        ...terms,
      }).strict().refine(validDates, dateError),
      onboard: rosterRow.extend({ email: z.string().trim().email().max(254).toLowerCase(),
        template: z.string().trim().min(1).max(80), ...terms }).strict().refine(validDates, dateError),
    },
  },
} as const;

// Validate the database's explicit projection, never a raw profile/contract.
// Even a newly added column in a canonical RPC cannot become assistant output.
const directoryRow = z.object({
  id: uuid, employment_active: z.boolean(), location_id: uuid.nullable(),
  manager_id: uuid.nullable(), needs_reassignment: z.boolean(),
}).strict();

export const peopleResults = {
  hr_employees: {
    list: z.object({ rows: z.array(directoryRow).max(100) }).strict(),
    roster_preflight: z.object({
      outcome: z.enum(['new', 'existing', 'pending', 'conflict', 'missing_email', 'invalid_branch']),
    }).strict(),
    roster_import: z.object({ outcome: z.enum(['created', 'existing']) }).strict(),
  },
  hr_contracts: {
    list: z.object({ page_count: z.number().int().min(0).max(50) }).strict(),
    assign_template: z.object({ contract_id: uuid }).strict(),
    onboard: z.object({ outcome: z.literal('created') }).strict(),
  },
} satisfies { [K in keyof typeof peopleTools]: Record<keyof typeof peopleTools[K]['actions'], z.ZodTypeAny> };