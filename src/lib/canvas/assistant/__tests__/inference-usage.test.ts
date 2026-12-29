import { randomUUID } from 'node:crypto';
import type OpenAI from 'openai';
import { acceptedUsage } from '@/lib/custom-automation/executor/accepted-usage';
import { getExecutionRouting } from '@/lib/services/ai/customer-routing';
import { platformOpenRouterProviderCost } from '@/lib/services/billing/agent-pricing';
import { uncertainResourceEffect } from '@/lib/tools/resource-errors';

jest.mock('@/lib/services/ai/customer-routing',()=>({getExecutionRouting:jest.fn()}));
const siteId=randomUUID(),id=`gen-${randomUUID()}`,model='test/model';
const get=jest.fn(),client={get} as unknown as Pick<OpenAI,'get'>;
const data={id,model,is_byok:false,total_cost:0.02};
beforeEach(()=>{
  get.mockReset();
  jest.mocked(getExecutionRouting).mockReturnValue({siteId,payer:'platform'});
});
it('reads only the accepted generation and uses separate upstream evidence when required',async()=>{
  get.mockResolvedValueOnce({data}).mockResolvedValueOnce({data:{...data,is_byok:true,upstream_inference_cost:0.03}});
  expect(await acceptedUsage(client,siteId,{id,model})).toEqual({cost:0.02,is_byok:false});
  expect(get).toHaveBeenCalledWith('/generation',expect.objectContaining({query:{id},maxRetries:0,timeout:2500}));
  const usage=await acceptedUsage(client,siteId,{id,model,usage:{is_byok:true,cost:0.02}});
  expect(platformOpenRouterProviderCost(usage)).toBeCloseTo(0.05);
  expect(get).toHaveBeenCalledTimes(2);
});
it('never looks up priced, unbound, aborted or customer work',async()=>{
  await acceptedUsage(client,siteId,{id,model,usage:{cost:0}});
  await acceptedUsage(client,siteId,{id,model},AbortSignal.abort());
  await acceptedUsage(client,siteId,{id:'',model});
  jest.mocked(getExecutionRouting).mockReturnValue(undefined);
  await acceptedUsage(client,siteId,{id,model});
  jest.mocked(getExecutionRouting).mockReturnValue({siteId,payer:'customer',connectionId:randomUUID(),policyVersion:1,credentialVersion:1});
  await acceptedUsage(client,siteId,{id,model});
  expect(get).not.toHaveBeenCalled();
});
it.each([{id:randomUUID()},{model:'other'},{total_cost:null},{total_cost:-1},{is_byok:true},{is_byok:null}])('preserves uncertainty on missing or mismatched evidence %j',async override=>{
  get.mockResolvedValueOnce({data:{...data,...override}});
  expect(await acceptedUsage(client,siteId,{id,model})).toBeUndefined();
  expect(get).toHaveBeenCalledTimes(1);
});
it('does not replay the request after a lookup failure or override conflicting cost evidence',async()=>{
  get.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce({data});
  const usage={cost:0.03,is_byok:true};
  for(let i=0;i<2;i++)expect(await acceptedUsage(client,siteId,{id,model,usage})).toBe(usage);
  expect(get).toHaveBeenCalledTimes(2);
  expect(uncertainResourceEffect('inference_billing_unconfirmed')).toBe(true);
});