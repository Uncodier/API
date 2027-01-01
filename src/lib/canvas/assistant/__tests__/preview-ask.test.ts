import './ordinary-ask-dependencies';
import { randomUUID, randomBytes } from 'node:crypto';
import { NextRequest } from 'next/server';
import { start } from 'workflow/api';
import { createClient } from '@supabase/supabase-js';
import { POST } from '@/app/api/robots/instance/assistant/route';
import * as askReview from '@/app/api/robots/instance/assistant/ask-review';
import { initializeAssistantRecovery, markAssistantRecoveryInFlight, checkpointAssistantRecovery } from '@/lib/services/robot-instance/assistant-recovery';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { insertUserActionLog } from '@/app/api/robots/instance/assistant/user-message-log';
import { createOpenRouterClient } from '@/lib/services/ai/openrouter';
import { renderCanvasStage } from '../../../cloud-files/inspect-renderer';
import { askStorage } from './ordinary-ask-storage';
import { nativeBatch } from './ordinary-ask-model';

jest.mock('../../../cloud-files/inspect-renderer',()=>({renderCanvasStage:jest.fn()}));

it.each(['single','sheet','failed_render','batched_write'])('ordinary Ask reviews a private draft without publishing pixels or source: %s',async mode=>{
  const env=process.env,site=randomUUID(),instance=randomUUID(),db=askStorage(site,instance);
  const jpeg=randomBytes(30),marker=randomUUID();
  process.env={...env,
    NEXT_PUBLIC_SUPABASE_URL:'https://db.example.invalid',NEXT_PUBLIC_SUPABASE_ANON_KEY:`sb_publishable_${randomBytes(24).toString('base64url')}`};
  try {
    const info=jest.spyOn(console,'info').mockImplementation(()=>{});
    jest.spyOn(askReview,'prepareWorkingObjective').mockResolvedValue({kind:'execute',request:'Review only',criteria:['Do not save'],
      operations:[{tool:mode==='sheet'?'preview_canvas_storyboard':'preview_canvas',action:'call',count:0,quantity:'unspecified'}],qualitative:true});
    const review=jest.spyOn(askReview,'reviewCandidate').mockImplementation(async (_context,messages)=>({isDone:true,messages,text:messages.at(-1).content}));
    (start as jest.Mock).mockResolvedValue({runId:randomUUID(),wakeUp:jest.fn()});
    jest.mocked(markAssistantRecoveryInFlight).mockResolvedValue({status:'begun',turnId:randomUUID()});
    jest.mocked(initializeAssistantRecovery).mockResolvedValue(randomUUID());
    jest.spyOn(globalThis,'fetch').mockRejectedValue(Error('Unexpected network access'));
    Object.assign(supabaseAdmin,db.ordinary);
    (createClient as jest.Mock).mockImplementation(db.client);
    (insertUserActionLog as jest.Mock).mockImplementation(db.insertAction);
    jest.mocked(renderCanvasStage).mockReset().mockResolvedValue(jpeg);
    if(mode==='failed_render')jest.mocked(renderCanvasStage).mockRejectedValue(new Error('private internal details'));
    const target={canvas_id:db.canvas,version:1};
    const draft={...target,...(mode==='sheet'?{seconds:[0,2.5,5]}:{second:2.5}),changes:[{old_text:'</main>',new_text:`<div class="cv-layer cv-text" data-layer-id="draft">${marker}</div></main>`}]};
    const missing=mode==='failed_render';
    const answer=missing?'Only structural checks.':'Draft reviewed at 2.5 seconds.';
    const preview:[string,object]=[mode==='sheet'?'preview_canvas_storyboard':'preview_canvas',draft];
    const batch=mode==='batched_write'?nativeBatch(preview,['write_on_canvas',{action:'patch',canvas_id:db.canvas,expected_version:1,changes:draft.changes}]):nativeBatch(preview);
    const provider=jest.fn().mockResolvedValueOnce(nativeBatch(['resolve_canvas_by_title',{title:db.title}]))
      .mockResolvedValueOnce(nativeBatch(['read_canvas',target])).mockResolvedValueOnce(batch)
      .mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',content:answer}}]});
    (createOpenRouterClient as jest.Mock).mockReturnValue({chat:{completions:{create:provider}}});
    const response=await POST(new NextRequest('https://api.example.invalid/api/robots/instance/assistant',{method:'POST',
      headers:{Authorization:`Bearer ${db.token}`},body:JSON.stringify({instance_id:instance,site_id:site,request_id:randomUUID(),
        message:`Review a draft heading at 2.5 seconds in ${db.title}. Do not save.`})}));
    const wire=await response.text();
    expect(wire).toContain(answer);
    expect(review).toHaveBeenCalledTimes(1);
    expect(renderCanvasStage).toHaveBeenCalledTimes(1);
    const entries=info.mock.calls.map(([m])=>m).filter(m=>typeof m==='string' && m.startsWith('{"event":"canvas_preview"')).map(s=>JSON.parse(s));
    expect(entries.map(e=>e.status)).toEqual(missing?['requested','authorized','render_started','render_failed']:
      ['requested','authorized','render_started','partial_render','attached','selected','included_in_provider_request','provider_response']);
    expect(new Set(entries.map(e=>e.preview_id)).size).toBe(1);
    const logs=JSON.stringify(entries);
    for(const secret of [marker,db.canvas,db.token,jpeg.toString('base64'),'private internal details'])expect(logs).not.toContain(secret);
    for (const [body] of provider.mock.calls) {
      expect(body).toMatchObject({model:'openai/gpt-6.2-sol',reasoning:{effort:'medium'}});
    }
    const last=provider.mock.calls[3][0].messages.at(-1);
    if(mode==='batched_write')expect(JSON.stringify(provider.mock.calls[3][0].messages)).toContain('preview_pending');
    if(missing){
      expect(last.content).toContain('render_failed');
      expect(last.content).not.toContain('private internal details');
    }else{
      expect(last.content[0].text).toContain(mode==='sheet'?'0, 2.5, 5 s':'2.5 s');
      expect(last.content[0].text).toContain('partial_render');
      expect(last.content[1].image_url.url).toBe('data:image/jpeg;base64,'+jpeg.toString('base64'));
    }
    const delivered=wire+JSON.stringify(db.published.mock.calls);
    expect(delivered).not.toContain(jpeg.toString('base64'));expect(delivered).not.toContain(marker);
    expect(checkpointAssistantRecovery).not.toHaveBeenCalled();expect(db.versions).toHaveLength(1);
  }finally{process.env=env;jest.restoreAllMocks();}
});