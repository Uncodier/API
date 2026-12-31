import { randomBytes, randomUUID } from 'node:crypto';
import { GET, PATCH } from '@/app/api/agents/[id]/tools/route';

const site = randomUUID(), id = randomUUID(), userId = randomUUID();
const mockGetUser = jest.fn(), mockAccess = jest.fn(), mockSave = jest.fn(), mockAgent = jest.fn();
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: {
  auth: {getUser: () => mockGetUser()},
  from: (table: string) => ({
    select() {return this;}, eq(...args: unknown[]) {mockAgent(...args);return this;}, abortSignal() {return this;},
    maybeSingle: () => ({data:{id}}), upsert: (...args: unknown[]) => {mockSave(...args);return {abortSignal:()=>({error:null})};},
    then(resolve: any) {return resolve({data:table === 'agent_mcp_tools' ? [{tool_name:'checkout',active:true}] : []});},
  }),
}}));
jest.mock('@/app/api/agents/tools/router/screen-access', () => ({ loadToolScreenAccess: () => mockAccess() }));
jest.mock('../mcp-catalog', () => ({agentCatalog: () => [{name:'checkout'},{name:'leads'}]}));
const context = {params: Promise.resolve({id})};
function req(changes?: unknown[], auth = true) {
  return new Request(`https://api.example.test/api/agents/${id}/tools?site_id=${site}`, {
    method: changes ? 'PATCH' : 'GET', headers: { 'Content-Type':'application/json',
      ...(auth ? {Authorization:`Bearer ${randomBytes(24).toString('hex')}`} : {}) },
    body: changes ? JSON.stringify({changes}) : undefined,
  });
}
beforeEach(() => {
  jest.clearAllMocks();
  mockGetUser.mockResolvedValue({data:{user:{id:userId, role:'authenticated',is_anonymous:false}}});
  mockAccess.mockResolvedValue({isAdmin:true});
});
it('requires a verified administrator and scopes the lookup', async () => {
  expect((await GET(req(undefined,false),context)).status).toBe(401);
  mockAccess.mockResolvedValueOnce({isAdmin:false});
  expect((await PATCH(req([{name:'checkout',active:false}]), context)).status).toBe(403);
  expect(mockSave).not.toHaveBeenCalled();
  const result = await GET(req(),context);
  expect(mockAgent).toHaveBeenCalledWith('site_id',site);
  expect(mockAgent).toHaveBeenCalledWith('id',id);
  const {tools, managedTools} = await result.json();
  expect(tools).toEqual([{name:'checkout',active:true},{name:'leads',active:false}]);
  const names = managedTools.map((tool: {name:string}) => tool.name);
  expect(names).toEqual(expect.arrayContaining(['hr_jobs','hr_applications','read_canvas','CREATE_TASK','CREATE_SALE','analyze_campaign']));
  expect(names).not.toContain('checkout');
  expect(names).not.toContain('leads');
  expect(names).toHaveLength(new Set(names).size);
  expect(managedTools.find((tool: {name:string}) => tool.name === 'hr_jobs')).toEqual({
    name:'hr_jobs',label:'HR Jobs',managedBy:'Workspace assistant',
  });
  expect((await PATCH(req([{name:'hr_jobs',active:true}]),context)).status).toBe(400);
  expect(mockSave).not.toHaveBeenCalled();
});
it('validates the whole batch and writes exact states in a single upsert', async () => {
  const off = {name:'checkout',active:false};
  for (const item of [off,{name:'unknown',active:true},{name:'leads',active:'false'}, {name:'leads',active:true,site_id:randomUUID()}]) {
    expect((await PATCH(req([off,item]),context)).status).toBe(400);
  }
  expect(mockSave).not.toHaveBeenCalled();
  expect((await PATCH(req([off,{name:'leads',active:true}]),context)).status).toBe(200);
  expect(mockSave).toHaveBeenCalledTimes(1);
  expect(mockSave.mock.calls[0][0]).toEqual([expect.objectContaining({site_id:site,agent_id:id,updated_by:userId,tool_name:'checkout',active:false}),
    expect.objectContaining({tool_name:'leads',active:true})]);
});