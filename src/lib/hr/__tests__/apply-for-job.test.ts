import { randomUUID } from 'node:crypto';
import { applyForJobTool } from '../apply-for-job';

const mockRpc = jest.fn();
jest.mock('@/lib/database/supabase-client', () => ({supabaseAdmin: {rpc: (...args: unknown[]) => mockRpc(...args)}}));
const site = randomUUID();
const execute = applyForJobTool(site).execute!;
const job = {slug:'assistant',title:'Assistant',location:'Remote'};
const page = {slug:'acme',jobs:[{...job,branch:randomUUID(),salary:123}]};
const target = {action:'apply',job_slug:job.slug};
const env = process.env;
const response = (data: unknown, error?: unknown) => ({abortSignal: async () => ({data,error})});

beforeEach(() => {
  mockRpc.mockReset().mockReturnValue(response(page));
  process.env = {...env,NEXT_PUBLIC_APP_URL:'https://jobs.example.test/'};
});
afterEach(() => { process.env = env; });

it('returns only public job fields, finds titles and locations, and rechecks intake on application', async () => {
  for (const query of [' ASSIST ', 'remote']) {
    expect(await execute({action:'list',query})).toEqual({success:true,total:1,jobs:[job],directory_url:'https://jobs.example.test/jobs/acme'});
  }
  expect(await execute(target)).toEqual({success:true,...job,status:'form_required',application_url:'https://jobs.example.test/jobs/acme/assistant/apply'});
  mockRpc.mockReturnValueOnce(response({...page,jobs:[]}));
  expect(await execute(target)).toMatchObject({success:false});
  expect(mockRpc.mock.calls).toEqual(Array(4).fill(['agent_job_openings',{p_site:site}]));
});

it('rejects scope overrides, personal data, unsupported actions and malformed destinations before reading', async () => {
  for (const args of [{...target,site_id:randomUUID()},{...target,resume:'text'},{...target,email:'test@example.test'},
    {action:'submit'}, {action:'apply'}, {...target,job_slug:'../other'}, {...target,job_slug:'privacy'}]) {
    expect(await execute(args)).toMatchObject({success:false});
  }
  expect(await applyForJobTool().execute!(target)).toMatchObject({success:false});
  expect(mockRpc).not.toHaveBeenCalled();
});

it('fails closed on missing or invalid publications, database errors and unsafe origins', async () => {
  for (const result of [response(null),response({...page,slug:'../other'}),response(page,{message:'private'})]) {
    mockRpc.mockReturnValueOnce(result);
    const value = await execute(target);
    expect(value).toMatchObject({success:false});
    expect(JSON.stringify(value)).not.toContain('private');
  }
  process.env.NEXT_PUBLIC_APP_URL='javascript:bad';
  expect(await execute(target)).toMatchObject({success:false});
});