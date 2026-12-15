import {randomUUID,randomBytes,createHash} from 'node:crypto';
import {canvasWorkerClient} from '../worker-client';
import {POST} from '@/app/api/cron/canvas-media/route';
jest.mock('../speech',()=>({prepareCanvasSpeech:jest.fn(()=>{throw Error('Unexpected provider path')})}));
const vars=['CANVAS_MEDIA_WORKER_ENABLED','CANVAS_MEDIA_WORKER_SECRET','CANVAS_MEDIA_WORKER_JWT','SUPABASE_URL','NEXT_PUBLIC_SUPABASE_URL','NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY'] as const;
const saved=new Map(vars.map(k=>[k,process.env[k]]));const host='https://project.example.invalid';
const jwt=(role:string)=>[randomBytes(8).toString('base64url'),Buffer.from(JSON.stringify({role,exp:Math.floor(Date.now()/1000)+600})).toString('base64url'),randomBytes(32).toString('base64url')].join('.');
beforeEach(()=>{process.env.NEXT_PUBLIC_SUPABASE_URL=host;delete process.env.SUPABASE_URL;process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY='sb_publishable_'+randomBytes(20).toString('hex');process.env.CANVAS_MEDIA_WORKER_JWT=jwt('canvas_media_worker');process.env.CANVAS_MEDIA_WORKER_SECRET=randomBytes(32).toString('base64url');process.env.CANVAS_MEDIA_WORKER_ENABLED='true'});
afterEach(()=>{jest.restoreAllMocks();for(const k of vars){const v=saved.get(k);if(v===undefined)delete process.env[k];else process.env[k]=v}});
it('rejects a privileged/missing credential, unexpected project, arbitrary RPC and non-source bucket',async()=>{
  const fetcher=jest.spyOn(global,'fetch').mockRejectedValue(Error('No network allowed'));
  const jwtSource=process.env.CANVAS_MEDIA_WORKER_JWT;process.env.CANVAS_MEDIA_WORKER_JWT=jwt('service_role');expect(()=>canvasWorkerClient()).toThrow();delete process.env.CANVAS_MEDIA_WORKER_JWT;expect(()=>canvasWorkerClient()).toThrow();
  process.env.CANVAS_MEDIA_WORKER_JWT=jwtSource;process.env.SUPABASE_URL='https://other.example.invalid';expect(()=>canvasWorkerClient()).toThrow();delete process.env.SUPABASE_URL;
  const db=canvasWorkerClient();expect((await db.rpc('not_media')).error).toBeTruthy();expect((await db.storage.from('assets').download('file').asStream()).error).toBeTruthy();expect(fetcher).not.toHaveBeenCalled();
});
it('checks scheduler auth, empty input and enablement before contacting only the fixed claim RPC',async()=>{
  const fetcher=jest.spyOn(global,'fetch').mockImplementation(async()=>new Response('null',{status:200,headers:{'content-type':'application/json'}}));
  const target='https://workspace.example.invalid/api/cron/canvas-media',headers={authorization:`Bearer ${process.env.CANVAS_MEDIA_WORKER_SECRET}`};
  expect((await POST(new Request(target,{method:'POST'}))).status).toBe(403);
  expect((await POST(new Request(target+'?site='+randomUUID(),{method:'POST',headers}))).status).toBe(400);
  expect((await POST(new Request(target,{method:'POST',headers,body:'{}'}))).status).toBe(400);
  delete process.env.CANVAS_MEDIA_WORKER_ENABLED;expect((await POST(new Request(target,{method:'POST',headers}))).status).toBe(503);expect(fetcher).not.toHaveBeenCalled();
  process.env.CANVAS_MEDIA_WORKER_ENABLED='true';const res=await POST(new Request(target,{method:'POST',headers}));expect(await res.json()).toEqual({status:'idle'});
  expect(fetcher).toHaveBeenCalledTimes(1);expect(fetcher).toHaveBeenCalledWith(host+'/rest/v1/rpc/canvas_media_claim',expect.objectContaining({redirect:'error',cache:'no-store',method:'POST'}));
});

it('permits an SDK download only on the configured private source path with the worker identity',async()=>{
  const bytes=Buffer.from('synthetic source body'),site=randomUUID(),id=randomUUID();
  const path=`${site}/${id}/${createHash('sha256').update(bytes).digest('hex')}.mp4`;
  const fetcher=jest.spyOn(global,'fetch').mockResolvedValue(new Response(bytes));
  const {data,error}=await canvasWorkerClient().storage.from('canvas-sources').download(path,{}, {cache:'no-store'}).asStream();
  expect(error).toBeNull();if(!data)throw Error('Missing stream');expect(await new Response(data).text()).toBe(bytes.toString());
  expect(fetcher).toHaveBeenCalledTimes(1);const [url,opts]=fetcher.mock.calls[0];expect(url).toBe(`${host}/storage/v1/object/canvas-sources/${path}`);expect(opts?.redirect).toBe('error');
  expect(new Headers(opts?.headers).get('authorization')===`Bearer ${process.env.CANVAS_MEDIA_WORKER_JWT}`).toBe(true);
});
