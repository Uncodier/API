import { randomUUID } from 'node:crypto';
import { GET } from '@/app/api/instances/[id]/plans/route';
import { servicePlanWrite } from '../service-write';
import { planReaderView } from '../reader-view';
import { resolveToolRequestPrincipal, canToolPrincipalAccessSite } from '@/lib/security/tool-request-principal';
import { assistantInstanceAccess, assistantUserDatabase } from '@/lib/security/assistant-instance-access';
import { supabaseAdmin } from '@/lib/database/supabase-client';
jest.mock('@/lib/security/tool-request-principal');
jest.mock('@/lib/security/assistant-instance-access');
jest.mock('@/app/api/instances/[id]/plans/create', () => ({createPlan: jest.fn()}));
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn() } }));

const id = randomUUID(), site_id = randomUUID(), user_id = randomUUID();
const ctx = {params: Promise.resolve({ id })};
const url = 'https://api.example.test/instance/plans';
const row = {id, site_id, title:'Review', status:'cancelled', completion_reason:'internal note', metadata:{run:'internal'},
  steps:[{id:'a',status:'cancelled',actual_output:'internal output',result:{assistant_execution:{messages:['internal history']}}}]};
const actor = {internal:false, userId:user_id, siteId:null, userSession:true as const};
const req = new Request(url);
beforeEach(() => jest.resetAllMocks());

it('exposes definition and state, not executor data or free-form outcome prose', () => {
  expect(planReaderView(row)).toEqual({ id, site_id, title:'Review', status:'cancelled', steps:[{id:'a',status:'cancelled'}] });
  expect(planReaderView({...row,completion_reason:'insufficient_credits'}).completion_reason).toBe('insufficient_credits');
});

it('does not dispatch service mutations for missing or non-service credentials', async () => {
  const write=jest.fn();
  expect((await servicePlanWrite(req,write)).status).toBe(401);
  expect((await servicePlanWrite(new Request(url,{headers:{'x-api-key':randomUUID()}}),write)).status).toBe(403);
  expect(write).not.toHaveBeenCalled();
});

it('requires a principal and valid pagination before reading a row', async () => {
  jest.mocked(resolveToolRequestPrincipal).mockResolvedValueOnce(null).mockResolvedValueOnce(actor);
  expect((await GET(req,ctx)).status).toBe(401);
  expect((await GET(new Request(url+'?limit=-1'),ctx)).status).toBe(400);
  expect(supabaseAdmin.from).not.toHaveBeenCalled();
  expect(assistantUserDatabase).not.toHaveBeenCalled();
});

it('uses the session client for both reads and projects the resulting plan', async () => {
  jest.mocked(resolveToolRequestPrincipal).mockResolvedValue(actor);
  jest.mocked(canToolPrincipalAccessSite).mockResolvedValue(true);
  jest.mocked(assistantInstanceAccess).mockResolvedValue(200);
  const q={select:jest.fn().mockReturnThis(),eq:jest.fn().mockReturnThis(),order:jest.fn().mockReturnThis(),
    maybeSingle:jest.fn().mockResolvedValue({data:{id,site_id,user_id}}),range:jest.fn().mockResolvedValue({data:[row]})};
  const from=jest.fn().mockReturnValue(q);
  jest.mocked(assistantUserDatabase).mockReturnValue({from} as unknown as ReturnType<typeof assistantUserDatabase>);
  const response=await GET(req,ctx);
  expect(await response.json()).toEqual({plans:[planReaderView(row)],limit:50,offset:0});
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(from.mock.calls.map(c=>c[0])).toEqual(['remote_instances','instance_plans']);
  expect(supabaseAdmin.from).not.toHaveBeenCalled();
  jest.mocked(assistantInstanceAccess).mockResolvedValue(404);
  expect((await GET(req,ctx)).status).toBe(404);
  expect(q.range).toHaveBeenCalledTimes(1);
});