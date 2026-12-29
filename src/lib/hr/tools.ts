import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { assertToolScreenAccess } from '@/app/api/agents/tools/router/screen-access';
import type { RequirementCommandSource } from '@/lib/services/requirement-command';
import { hrAdminAssistantEnabled, hrOnboardEnabled } from '@/lib/tools/assistant-tool-flags';
import { peopleResults, peopleTools } from './people';
import { timeResults, timeTools } from './time';
import { dispatchHr, HrError } from './transport';

const uuid = z.string().uuid();
const hostSchema = z.object({ siteId: uuid, userId: uuid, instanceId: uuid, actionId: uuid }).strict();
const definitions = { ...peopleTools, ...timeTools };
const receipts = { ...peopleResults, ...timeResults };
const screens = {
  hr_employees: '/organization-chart', hr_contracts: '/hr/contracts', hr_attendance: '/attendance', hr_corrections: '/attendance/corrections',
} satisfies Record<keyof typeof definitions, string>;
export { hrAdminAssistantEnabled };
const invalid = () => ({ success: false, executed: false, error: 'Invalid HR batch. Describe the tool and check action, items and apply.' });
const unverified = () => ({ success: false, automatic_retry: false, error: 'Unverified HR outcome. Reconcile in the HR screen before any retry.' });

/** This factory is registered only in the interactive assistant. The SQL bridge
 * independently verifies the live user action, manager, and confirmation. */
export function createHrTools(host: RequirementCommandSource, dispatch?: typeof dispatchHr, beforeOnboard?: () => Promise<void>) {
  const bound = hostSchema.safeParse(host);
  if (!bound.success || !hrAdminAssistantEnabled()) return [];
  return Object.entries(definitions).map(([name, definition]) => {
    const onboard = name === 'hr_contracts' && beforeOnboard && hrOnboardEnabled();
    const actions: Record<string, z.ZodTypeAny> = Object.fromEntries(Object.entries(definition.actions)
      .filter(([action]) => action !== 'onboard' || onboard));
    const resultSchemas: Record<string, z.ZodTypeAny> = receipts[name as keyof typeof receipts];
    const reads: readonly string[] = definition.readActions;
    const schemas = Object.entries(actions).flatMap(([action, row]) => {
      const read = reads.includes(action);
      const max = action === 'employee_punches' ? 5 : action === 'onboard' || (read && action !== 'roster_preflight') ? 1 : 25;
      const batch = z.object({ action: z.literal(action), items: z.array(row).min(1).max(max), apply: z.literal(false).optional() }).strict();
      const confirm = z.object({ action: z.literal(action), apply: z.literal(true) }).strict();
      return read ? [batch] : [batch, confirm];
    });
    const variants = schemas.map(s => zodToJsonSchema(s, { $refStrategy: 'none' }));
    return {
      name, description: `${onboard ? 'onboard creates one NEW direct HR employee and assigns a reviewed template by exact label atomically. Preflight first. Never for Recruitment applicants. ' : ''}${definition.description} Returns counts, not individual records. To write: preview with items, present the confirmation_message, then after the user sends that exact message call with only action and apply=true. Never reconstruct or resend rows.`,
      parameters: { type: 'object', required: ['action'], additionalProperties: false,
        properties: { action: { type: 'string', enum: Object.keys(actions) }, items: { type: 'array', minItems: 1, maxItems: 25 }, apply: { type: 'boolean' } }, oneOf: variants },
      execute: async (raw: unknown) => {
        if (!hrAdminAssistantEnabled()) return { success: false, executed: false, error: 'HR tools are disabled.' };
        await assertToolScreenAccess(name, bound.data);
        const action = raw && typeof raw === 'object' && 'action' in raw ? raw.action : undefined;
        if (typeof action !== 'string' || !Object.hasOwn(actions, action)) return invalid();
        const input = schemas.filter(s => s.shape.action.value === action).map(s => s.safeParse(raw)).find(p => p.success)?.data;
        if (!input) return invalid();
        const apply = input.apply === true;
        const items = 'items' in input ? input.items : null;
        // All input is parsed before dispatch: no per-item network calls and no partial validation.
        if (items && new Set(items.map(row => JSON.stringify(row))).size !== items.length) return invalid();
        if (items && action === 'employee_punches' && new Set(items.map(row => row.employee_id)).size !== items.length) return invalid();
        const operation = `${name.slice(3)}.${action}`;
        if (action === 'onboard') {
          if (!beforeOnboard || !hrOnboardEnabled()) return invalid();
          try { await beforeOnboard(); } catch (error) {
            if (error instanceof Error && error.name === 'RecoveryError') throw error;
            return { success: false, executed: false, error: 'A live HR session is required.' };
          }
        }
        let response: unknown;
        try {
          response = await (dispatch ?? dispatchHr)(bound.data, operation, items, apply);
        } catch (error) {
          // Only use transport-owned messages, never provider details or row values.
          if (!(error instanceof HrError) || error.code === 'outcome_unknown') return unverified();
          return { success: false, code: error.code, error: error.message, automatic_retry: false };
        }
        if (!reads.includes(action) && items) {
          const preview = z.object({ confirmation_message: z.string(), count: z.literal(items.length) }).strict().safeParse(response);
          const prefix = `Confirm HR ${operation} (${items.length}): `;
          if (!preview.success || !preview.data.confirmation_message.startsWith(prefix) || !uuid.safeParse(preview.data.confirmation_message.slice(prefix.length)).success) return unverified();
          return { success: true, operation, applied: false, ...preview.data };
        }
        const results = z.array(resultSchemas[action]).min(1).max(25);
        const receipt = z.object({ results: items ? results.length(items.length) : results }).strict().safeParse(response);
        if (!receipt.success) return unverified();
        // The bridge and its canonical RPCs are server-only. Never give rows,
        // timestamps, IDs, per-employee breakdowns or cursors to the ordinary
        // tool router (or to its model, stream, history or sibling tools).
        const counts: Record<string, number> = {};
        let count = 0;
        for (const result of receipt.data.results) {
          count += result.page_count ?? (Array.isArray(result.rows) ? result.rows.length : 1);
          // Both fields, when present, were validated against fixed domain enums.
          const status = result.outcome ?? result.status;
          if (status) counts[status] = (counts[status] ?? 0) + 1;
        }
        return { success: true, operation, applied: apply, count, ...(Object.keys(counts).length ? { counts } : {}),
          details_screen: name === 'hr_employees' && action !== 'list' ? '/hr' : screens[name as keyof typeof screens] };
      },
    };
  });
}