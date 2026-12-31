import { z } from 'zod';
import type { CustomerSupportToolDefinition } from '@/lib/services/customer-support-tool-catalog';

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/);
const jobSlug = slug.refine(value => !['apply', 'talent', 'privacy'].includes(value));
const portal = z.object({
  slug,
  jobs: z.array(z.object({ slug: jobSlug, title: z.string(), location: z.string() })),
});
const input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list'), query: z.string().trim().min(1).max(120).optional() }).strict(),
  z.object({ action: z.literal('apply'), job_slug: jobSlug }).strict(),
]);
const unavailable = { success: false, error: 'Job applications are temporarily unavailable.' };

function appOrigin() {
  const url = new URL(process.env.NEXT_PUBLIC_APP_URL?.trim() || 'https://app.makinari.com');
  const local = process.env.NODE_ENV !== 'production' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password ||
      url.search || url.hash || url.pathname !== '/') throw Error('Invalid application origin');
  return url.origin;
}

/** Only the assigned message runtime supplies the site. The candidate, not the model,
 * submits the application and acknowledges the current notice on the public form. */
export function applyForJobTool(siteId?: string): CustomerSupportToolDefinition {
  return {
    name: 'apply_for_job',
    description: 'Help candidates find open jobs and apply for vacancies. List public openings, then use apply with the selected job slug and share the exact application_url. Never collect a resume or personal details in chat or claim an application was submitted.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'apply'] },
        query: { type: 'string', maxLength: 120, description: 'Optional job title or location for list.' },
        job_slug: { type: 'string', description: 'Required for apply. Use an exact slug returned by list.' },
      },
    },
    async execute(args: unknown) {
      const request = input.safeParse(args);
      if (!request.success || !siteId || !z.string().uuid().safeParse(siteId).success) {
        return { success: false, error: 'Use list with an optional query or apply with a job_slug.' };
      }
      const selection = request.data;
      try {
        const { supabaseAdmin } = await import('@/lib/database/supabase-client');
        const result = await supabaseAdmin.rpc('agent_job_openings', { p_site: siteId }).abortSignal(AbortSignal.timeout(5000));
        if (result.error) return unavailable;
        const employer = portal.nullable().parse(result.data);
        if (!employer) return { success: false, error: 'No public jobs portal is available.' };
        const directory = `${appOrigin()}/jobs/${employer.slug}`;
        if (selection.action === 'apply') {
          const job = employer.jobs.find(entry => entry.slug === selection.job_slug);
          if (!job) return { success: false, error: 'This job is not open for applications.' };
          return { success: true, status: 'form_required', ...job, application_url: `${directory}/${job.slug}/apply` };
        }
        const query = selection.query?.toLowerCase();
        const jobs = employer.jobs.filter(job => !query || [job.title, job.location, job.slug]
          .some(value => value.toLowerCase().includes(query)));
        return { success: true, directory_url: directory, total: jobs.length, jobs: jobs.slice(0, 20) };
      } catch {
        return unavailable;
      }
    },
  };
}