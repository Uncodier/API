import { z } from 'zod';
import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';
import { withDraft, type DraftInput } from '@/lib/tools/confirmed-drafts';

const operations = {
  hr_jobs: ['list'],
  hr_applications: ['stage_counts', 'overdue'],
  hr_candidates: ['pool_counts'],
  hr_interviews: ['upcoming', 'feedback_due'],
  hr_offers: ['expiring', 'handoff_pending', 'review_hire', 'review_contract'],
} as const;
const descriptions: Record<keyof typeof operations, string> = {
  hr_jobs: 'Count open job openings, not positions.',
  hr_applications: 'Count applications by stage, or those still Applied after 48 hours.',
  hr_candidates: 'Count talent pool profiles with future contact permission.',
  hr_interviews: 'Count upcoming interviews (days defaults to 7) or completed slots awaiting feedback.',
  hr_offers: 'review_hire opens accepted offers awaiting hire; review_contract opens hires missing terms. Optional exact opening slug only for review. Count expiring or accepted offers awaiting HR. Never accept for a candidate.',
};
const destinations = {
  hr_jobs: '/hr/jobs', hr_applications: '/hr/applications', hr_candidates: '/hr/candidates',
  hr_interviews: '/hr/interviews', hr_offers: '/hr/offers',
};
type Name = keyof typeof operations;
const filters = {
  opening: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/).optional(), department: z.string().trim().min(1).max(120).optional(),
  branch: z.string().trim().min(1).max(120).optional(), days: z.number().int().min(1).max(90).optional(),
};
const request = z.object({ action:z.string(), ...filters }).strict();
export type RecruitmentDispatch = (name: Name, input: z.infer<typeof request> | DraftInput) => Promise<unknown>;
const count = z.number().int().safe().min(5).nullable();
const stages = z.object({ Applied: count, Screening: count, Interview: count, Offer: count, Hired: count,
  Rejected: count, Withdrawn: count, Declined: count }).strict();
const denied = { success: false, error: 'Recruitment summary unavailable.' };
const enabled = () => process.env.HR_ADMIN_ASSISTANT_ENABLED === 'true' && process.env.RECRUITMENT_ASSISTANT_ENABLED === 'true';

export function createRecruitmentTools(dispatch: RecruitmentDispatch): RoutedTool[] {
  if (typeof dispatch !== 'function' || !enabled()) return [];
  const tools = (Object.keys(operations) as Name[]).map<RoutedTool>(name => ({
    name, effect: 'read',
    description: `${descriptions[name]} Owner-only workspace totals. Null means suppressed (fewer than five), not zero. Review details in Recruitment.`,
    parameters: { type: 'object', properties: { action: { type: 'string', enum: [...operations[name]] },
      ...(name !== 'hr_candidates' && {
        opening: {type:'string',description:'Exact opening slug, not candidate data.'},
        department: {type:'string',description:'Exact department name.'}, branch:{type:'string',description:'Exact branch name.'},
      }),
      ...((name==='hr_interviews'||name==='hr_offers') && {days:{type:'integer',minimum:1,maximum:90,description:'Only upcoming or expiring.'}}),
    },
      required: ['action'], additionalProperties: false },
    async execute(raw: unknown) {
      const input = request.safeParse(raw);
      if (!enabled() || !input.success ||
          (name==='hr_candidates' && Object.keys(input.data).length!==1) ||
          (input.data.days!==undefined && !['upcoming','expiring'].includes(input.data.action)) ||
          !operations[name].some(action => action === input.data.action)) return denied;
      try {
        const action = input.data.action;
        const review = action === 'review_hire' || action === 'review_contract';
        if (review && (input.data.department !== undefined || input.data.branch !== undefined)) return denied;
        const schema = action === 'stage_counts' ? stages : z.object({ count }).strict();
        // Authorize via the delegated aggregate; the private workspace alone
        // resolves individual applications. Never infer a match from a count.
        const result = schema.safeParse(await dispatch(name, review ? { ...input.data, action: 'handoff_pending' } : input.data));
        if (!result.success) return denied;
        if (review) {
          const params = new URLSearchParams({ pending: action === 'review_hire' ? 'hire' : 'contract' });
          if (input.data.opening) params.set('opening', input.data.opening);
          return { applied: false, requires_private_review: true, path: `/hr/offers?${params}` };
        }
        return { ...result.data, details_screen: '/hr/recruitment', path: destinations[name] };
      } catch (error) {
        if (error instanceof Error && error.name === 'RecoveryError') throw error;
        return denied;
      }
    },
  }));
  return tools.map(tool => tool.name === 'hr_jobs'
    ? withDraft(tool, 'hr_jobs', enabled, input => dispatch('hr_jobs', input)) : tool);
}