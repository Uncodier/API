import {timingSafeEqual,createHash} from 'node:crypto';
import {canvasWorkerClient} from '@/lib/canvas/media/worker-client';
import {processCanvasMedia} from '@/lib/canvas/media/worker';
import {prepareCanvasSpeech} from '@/lib/canvas/media/speech';

export const maxDuration=300;
const reply=(status:number,body:object)=>Response.json(body,{status,headers:{'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}});
const hash=(s:string)=>createHash('sha256').update(s).digest();
export async function POST(req:Request){
  const secret=process.env.CANVAS_MEDIA_WORKER_SECRET;
  if(!secret||secret.length<32||!timingSafeEqual(hash(`Bearer ${secret}`),hash(req.headers.get('authorization')??'')))return reply(403,{error:'forbidden'});
  if(req.body||new URL(req.url).search)return reply(400,{error:'invalid_input'});
  if(process.env.CANVAS_MEDIA_WORKER_ENABLED!=='true')return reply(503,{error:'disabled'});
  // Dedicated media role only after scheduler authentication. A committed job,
  // not an HTTP argument, supplies the RLS-checked actor/site/pin.
  try{return reply(200,{status:await processCanvasMedia(canvasWorkerClient(),prepareCanvasSpeech)})}catch{return reply(503,{error:'unavailable'})}
}
