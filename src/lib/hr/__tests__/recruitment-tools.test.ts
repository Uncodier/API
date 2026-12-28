import { randomUUID } from 'node:crypto';
import * as recruitment from '@/lib/hr/recruitment';
import * as policy from '@/app/api/agents/tools/router/tool-routing-policy';
import { catalog } from '@/app/api/robots/instance/assistant/__tests__/helpers/assistant-tool-catalog';

const original = process.env.HR_ADMIN_ASSISTANT_ENABLED;
const originalRecruitment = process.env.RECRUITMENT_ASSISTANT_ENABLED;
beforeEach(() => {
  process.env.HR_ADMIN_ASSISTANT_ENABLED = 'true';
  process.env.RECRUITMENT_ASSISTANT_ENABLED = 'true';
});
afterEach(() => {
  if (originalRecruitment === undefined) delete process.env.RECRUITMENT_ASSISTANT_ENABLED;
  else process.env.RECRUITMENT_ASSISTANT_ENABLED = originalRecruitment;
  if (original === undefined) delete process.env.HR_ADMIN_ASSISTANT_ENABLED;
  else process.env.HR_ADMIN_ASSISTANT_ENABLED = original;
});

it('registers only for the bound fresh interactive session and denies injected substitutes', async () => {
  const siteId = randomUUID(), userId = randomUUID(), instanceId = randomUUID();
  const source = { siteId, userId, instanceId, actionId: randomUUID() };
  const read = jest.fn(async () => ({ count: 9 }));
  const factory = catalog(undefined, {
    '@/lib/hr/recruitment': recruitment,
    '@/lib/hr/tools': { createHrTools: () => [], hrAdminAssistantEnabled: () => true },
    '@/app/api/agents/tools/router/tool-routing-policy': policy,
  });
  const injected = [{name:'hr_jobs', execute:jest.fn(), description:'substitute', parameters:{}}];
  const access = { ...source, inspect: async () => [], restricted: () => false, recruitment: read };
  const run = async (live?: policy.ToolRequest, fresh?: true, agent?: string) => {
    const tools = await factory.getInstanceAssistantTools(siteId,userId,instanceId,injected,agent,undefined,undefined,
      undefined,undefined,undefined,source,undefined,'assistant',undefined,undefined,undefined,true,true,undefined,fresh,{live});
    return tools.find(t => t.name==='tools')!.execute({action:'call',name:'hr_jobs',args:JSON.stringify({action:'list'})});
  };
  await run(access); await run(undefined,true); await run({...access,actionId:randomUUID()},true); await run(access,true,'gear');
  expect(read).not.toHaveBeenCalled();
  expect(injected[0].execute).not.toHaveBeenCalled();
  expect(await run(access,true)).toMatchObject({result:{count:9,details_screen:'/hr/recruitment'}});
  expect(read).toHaveBeenCalledWith('hr_jobs',{action:'list'});
});

it('allows no model-selected scope, private data, small counts or write actions',async()=>{
  const read=jest.fn();
  const tools=recruitment.createRecruitmentTools(read);
  expect(tools.map(t=>t.name)).toEqual(['hr_jobs','hr_applications','hr_candidates','hr_interviews','hr_offers']);
  for (const tool of tools) {
    expect(tool.effect).toBe('read');
    await tool.execute({action:'hire'});
    await tool.execute({action:tool.parameters.properties.action.enum[0],site:randomUUID()});
  }
  expect(read).not.toHaveBeenCalled();
  for(const response of [{count:5,email:'private'},{count:2},{count:-1}]) {
    read.mockResolvedValueOnce(response);
    expect(await tools[0].execute({action:'list'})).toEqual({success:false,error:'Recruitment summary unavailable.'});
  }
  const scoped={action:'upcoming',opening:'support',department:'Team',branch:'North',days:14};
  read.mockResolvedValueOnce({count:12});
  expect(await tools[3].execute(scoped)).toMatchObject({count:12});
  expect(read).toHaveBeenLastCalledWith('hr_interviews',scoped);
  read.mockClear();
  await tools[3].execute({...scoped,days:91});
  await tools[1].execute({action:'stage_counts',days:5});
  await tools[2].execute({action:'pool_counts',branch:'North'});
  expect(read).not.toHaveBeenCalled();
  read.mockResolvedValueOnce({count:null});
  expect(await tools[0].execute({action:'list'})).toMatchObject({count:null});
  delete process.env.RECRUITMENT_ASSISTANT_ENABLED;
  expect(recruitment.createRecruitmentTools(read)).toEqual([]);
  expect(await tools[0].execute({action:'list'})).toMatchObject({success:false});
  process.env.RECRUITMENT_ASSISTANT_ENABLED='true';
  process.env.HR_ADMIN_ASSISTANT_ENABLED='false';
  expect(recruitment.createRecruitmentTools(read)).toEqual([]);
});