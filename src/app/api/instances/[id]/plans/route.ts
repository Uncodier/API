import { NextResponse } from 'next/server';
import { z } from 'zod';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { resolveToolRequestPrincipal, canToolPrincipalAccessSite } from '@/lib/security/tool-request-principal';
import { assistantInstanceAccess, assistantUserDatabase } from '@/lib/security/assistant-instance-access';
import { planReaderColumns, planReaderView } from '@/app/api/agents/tools/instance_plan/reader-view';
import { createPlan } from './create';

const filters = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100000).default(0),
  status: z.enum(['pending','active','in_progress','paused','blocked','completed','cancelled','failed']).optional(),
  plan_type: z.enum(['objective','task']).optional() }).strict();
const reply = (body: unknown, status: number) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  try {
    const principal = await resolveToolRequestPrincipal(request);
    if (!principal) return reply({ error: 'Authentication required' }, 401);
    const { id } = await params;
    const search = new URL(request.url).searchParams;
    const parsed = filters.safeParse(Object.fromEntries(search));
    if (!z.string().uuid().safeParse(id).success || !parsed.success || [...search.keys()].some(k => search.getAll(k).length !== 1)) {
      return reply({ error: 'Invalid instance plan filters' }, 400);
    }
    // A browser token reads both rows through RLS. For a site key, the access
    // helper also checks the verified key actor owns the instance.
    const db = principal.userSession ? assistantUserDatabase(request) : supabaseAdmin;
    const { data: instance, error } = await db.from('remote_instances').select('id,site_id,user_id').eq('id',id).maybeSingle();
    if (error) return reply({ error: 'Plan list unavailable' }, 503);
    if (!instance || !await canToolPrincipalAccessSite(principal, instance.site_id)) return reply({ error: 'Instance unavailable' }, 404);
    const access = await assistantInstanceAccess(request, principal, instance);
    if (access !== 200) return reply({ error: 'Instance unavailable' }, access);
    const { limit, offset, status, plan_type } = parsed.data;
    let query = db.from('instance_plans').select(planReaderColumns).eq('site_id', instance.site_id).eq('instance_id', id);
    if (!principal.internal && !principal.userSession) query = query.eq('user_id', principal.userId!);
    if (status) query = query.eq('status', status);
    if (plan_type) query = query.eq('plan_type', plan_type);
    const result = await query.order('created_at', { ascending: false }).order('id', { ascending: false }).range(offset, offset + limit - 1);
    if (result.error) return reply({ error: 'Plan list unavailable' }, 503);
    return reply({ plans: result.data.map(planReaderView), limit, offset }, 200);
  } catch { return reply({ error: 'Plan list unavailable' }, 503); }
}

export async function POST(request: Request, { params }: Context) {
  return createPlan(request, (await params).id);
}