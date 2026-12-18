import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { POST } from '../route';
import { assistantUserDatabase } from '@/lib/security/assistant-instance-access';
import { authorizeInferenceRequest } from '@/lib/services/ai/customer-routing-http';
import { SummaryGenerationService } from '@/lib/services/summary/SummaryGenerationService';
jest.mock('@/lib/security/assistant-instance-access', () => ({assistantUserDatabase:jest.fn()}));
jest.mock('@/lib/services/ai/customer-routing-http', () => ({authorizeInferenceRequest:jest.fn()}));
jest.mock('@/lib/security/request-rate-limit', () => ({enforceRequestRateLimit:jest.fn(),getAuthenticatedRateIdentity:jest.fn()}));
jest.mock('@/lib/services/summary/SummaryGenerationService', () => ({SummaryGenerationService:{summarize:jest.fn(),summarizeSource:jest.fn()}}));

const id = randomUUID(), site_id = randomUUID(), userId = randomUUID();
const principal = { userSession:true as const, internal:false, siteId:null, userId };
const row = { id, site_id, updated_at:'2026-01-01T00:00:00Z', title:'Invoice', description:'Due in January', data:{amount:100} };
const call = () => POST(new NextRequest('https://api.example.test/api/ai/summary', {
  method:'POST', body:JSON.stringify({ site_id,source:{collection:'records',id} }) }));
const q = { select:jest.fn().mockReturnThis(), eq:jest.fn().mockReturnThis(), is:jest.fn().mockReturnThis(),
  abortSignal:jest.fn().mockReturnThis(),maybeSingle:jest.fn() };
const from = jest.fn(() => q);
beforeEach(() => {
  jest.clearAllMocks(); q.maybeSingle.mockReset();
  jest.mocked(authorizeInferenceRequest).mockResolvedValue({ principal,routing:undefined });
  jest.mocked(assistantUserDatabase).mockReturnValue({from} as unknown as ReturnType<typeof assistantUserDatabase>);
  jest.mocked(SummaryGenerationService.summarize).mockResolvedValue({success:true,summary:'An invoice is due in January.'});
});
it.each([{internal:true,userId:null,siteId:null},{internal:false,userId,siteId:site_id}])('requires a real user session for document source reads', async actor => {
  jest.mocked(authorizeInferenceRequest).mockResolvedValue({principal:actor,routing:undefined});
  expect((await call()).status).toBe(403);
  expect(from).not.toHaveBeenCalled(); expect(SummaryGenerationService.summarizeSource).not.toHaveBeenCalled();
});
it('does not dispatch inference when RLS hides the source', async () => {
  q.maybeSingle.mockResolvedValue({data:null,error:null});
  expect((await call()).status).toBe(404);
  expect(SummaryGenerationService.summarize).not.toHaveBeenCalled();
});
it.each([[null,404],[{...row,updated_at:'2026-01-02T00:00:00Z'},409]])('withholds a result if the document disappears or changes during inference', async (data,status) => {
  q.maybeSingle.mockResolvedValueOnce({data:row}).mockResolvedValueOnce({data});
  const result=await call();expect(result.status).toBe(status);
  expect(await result.json()).not.toHaveProperty('summary');
  expect(SummaryGenerationService.summarizeSource).not.toHaveBeenCalled();
});
it('returns an uncached summary of only the tenant-scoped source and checks again on the next request', async () => {
  q.maybeSingle.mockResolvedValueOnce({data:row}).mockResolvedValueOnce({data:row}).mockResolvedValue({data:null});
  const result=await call();expect(result.status).toBe(200); expect(result.headers.get('Cache-Control')).toContain('no-store');
  expect(q.eq).toHaveBeenCalledWith('id',id);expect(q.eq).toHaveBeenCalledWith('site_id',site_id);
  expect(from.mock.calls).toEqual([['records'],['records']]);
  expect((await call()).status).toBe(404);expect(SummaryGenerationService.summarize).toHaveBeenCalledTimes(1);
});