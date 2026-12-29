import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/robots/instance/assistant/route';
import { CreditService } from '@/lib/services/billing/CreditService';
import { transcribeAudioBuffer } from '@/lib/services/ai/transcribeAudio';
import { parseCanvasDocument } from '../../source-index';
import { nativeBatch, observeDispatches } from './ordinary-ask-model';
import type { askStorage } from './ordinary-ask-storage';

/** Real HTTP admission, tool routing, decoder, timeline mapping, writer and SSE.
 * Only the model, speech provider, billing and storage are offline fixtures. */
export async function exerciseEditorSpeech(db:ReturnType<typeof askStorage>,siteId:string,instanceId:string,provider:jest.Mock) {
  const model='fixture-transcription';
  process.env.AZURE_OPENAI_TRANSCRIPTION_DEPLOYMENT=model;
  process.env.AZURE_OPENAI_TRANSCRIPTION_ENDPOINT='https://fixture.openai.azure.com';
  process.env.AZURE_OPENAI_TRANSCRIPTION_API_KEY=randomBytes(32).toString('hex');
  const downloads=db.installVideo(execFileSync(process.env.FFMPEG_PATH||'ffmpeg',['-v','error','-nostdin','-f','lavfi','-i','color=s=64x64:d=4',
    '-f','lavfi','-i','sine=frequency=500:duration=4','-threads','1','-c:v','mpeg4','-c:a','aac','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']));
  const timeline={start:0.4,end:1.5,text:db.speech};
  jest.mocked(transcribeAudioBuffer).mockResolvedValueOnce({success:true,model,text:db.speech,segments:[timeline]});
  const audit=observeDispatches(provider);
  provider.mockImplementation(({messages})=>{
    const previous=messages.at(-1);
    if(previous.role==='user')return nativeBatch(['read_screen_context',{}]);
    const {name,result}=JSON.parse(previous.content);
    const output=result?.output;
    if(name==='read_screen_context' && output?.videos[0].workspace)return nativeBatch(['read_canvas',{canvas_id:output.resource.id}]);
    if(name==='read_canvas' && output?.html===db.versions[0])return nativeBatch(['transcribe_canvas_video',{operation:'new',mode:'classic'}]);
    if(name==='transcribe_canvas_video' && output?.items[0].text===db.speech) {
      const line=output.items[0];
      const overlay=`<div class="cv-layer cv-text" data-layer-id="note" data-enter="fade" data-enter-ms="250" data-in="${line.timeline_from_ms}" data-out="${line.timeline_to_ms}">Explanation</div>`;
      return nativeBatch(['write_on_canvas',{action:'apply_captions',canvas_id:db.canvas,expected_version:1,
        changes:[{old_text:'</main>',new_text:overlay+'</main>'}]}]);
    }
    if(name!=='write_on_canvas'||!output?.saved)throw Error('Unexpected operation');
    return {choices:[{finish_reason:'stop',message:{role:'assistant',content:'Guardado.'}}]};
  });
  const data={site_id:siteId,instance_id:instanceId,request_id:randomUUID(),message:'aplica captions y animaciones para explicar el video',
    resource_context:{type:'canvas',id:db.canvas,version:1,selection:[],read_only:false}};
  const send=()=>POST(new NextRequest('https://api.example.invalid/api/robots/instance/assistant',{method:'POST',
    headers:{Authorization:`Bearer ${db.token}`},body:JSON.stringify(data)}));
  const stream=await (await send()).text();
  expect(stream).toContain('Guardado.');expect(stream).toContain('resource_receipt');
  expect((await send()).status).toBe(202);
  audit.verify(downloads);
  expect(db.rpc.mock.calls.filter(([name])=>name==='claim_native_canvas_audio')).toHaveLength(1);
  expect(db.rpc.mock.calls.filter(([name])=>name==='write_native_canvas')).toHaveLength(1);
  expect(db.versions).toHaveLength(2);
  expect(parseCanvasDocument(db.versions[1]).layers.slice(1)).toMatchObject([
    {id:'note',inMs:400,outMs:1500,attrs:{'data-enter':'fade'}},{text:db.speech,inMs:400,outMs:1500}]);
  expect(CreditService.deductCredits).toHaveBeenCalledTimes(1);
  expect(transcribeAudioBuffer).toHaveBeenCalledTimes(1);
  const history = db.published.mock.calls.flat(2) as any[];
  expect(history.filter(row=>row.log_type==='tool_call').map(row=>row.tool_name))
    .toEqual(['read_screen_context','read_canvas','transcribe_canvas_video','write_on_canvas']);
  expect(history.filter(row=>row.log_type==='agent_action').map(row=>row.message)).toEqual(['Guardado.']);
  expect(JSON.stringify(db.published.mock.calls)).not.toContain(db.speech);
}
