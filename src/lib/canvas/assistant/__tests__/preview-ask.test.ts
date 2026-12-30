import './ordinary-ask-dependencies';
import { randomUUID, randomBytes } from 'node:crypto';
import { NextRequest } from 'next/server';
import { start } from 'workflow/api';
import { createClient } from '@supabase/supabase-js';
import { POST } from '@/app/api/robots/instance/assistant/route';
import { resolveAssistantHistoryModel } from '@/app/api/robots/instance/assistant/history-model';
import { initializeAssistantRecovery, markAssistantRecoveryInFlight, checkpointAssistantRecovery } from '@/lib/services/robot-instance/assistant-recovery';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { insertUserActionLog } from '@/app/api/robots/instance/assistant/user-message-log';
import { createOpenRouterClient } from '@/lib/services/ai/openrouter';
import { renderCanvasStage } from '../../../cloud-files/inspect-renderer';
import { askStorage } from './ordinary-ask-storage';
import { nativeBatch } from './ordinary-ask-model';

jest.mock('../../../cloud-files/inspect-renderer',()=>({renderCanvasStage:jest.fn()}));

it.each(['single','sheet','no_vision','failed_render','batched_write'])('ordinary Ask reviews a private draft without publishing pixels or source: %s',async mode=>{
  const env=process.env,site=randomUUID(),instance=randomUUID(),db=askStorage(site,instance);
  const jpeg=randomBytes(30),marker=randomUUID();
  process.env={...env,
    CANVAS_PLATFORM_APPROVED_VISION_MODEL:resolveAssistantHistoryModel('instance-assistant').model,
    NEXT_PUBLIC_SUPABASE_URL:'https://db.example.invalid',NEXT_PUBLIC_SUPABASE_ANON_KEY:`sb_publishable_${randomBytes(24).toString('base64url')}`};
  try {
    (start as jest.Mock).mockResolvedValue({runId:randomUUID(),wakeUp:jest.fn()});
    jest.mocked(markAssistantRecoveryInFlight).mockResolvedValue({status:'begun',turnId:randomUUID()});
    jest.mocked(initializeAssistantRecovery).mockResolvedValue(randomUUID());
    jest.spyOn(globalThis,'fetch').mockRejectedValue(Error('Unexpected network access'));
    Object.assign(supabaseAdmin,db.ordinary);
    (createClient as jest.Mock).mockImplementation(db.client);
    (insertUserActionLog as jest.Mock).mockImplementation(db.insertAction);
    jest.mocked(renderCanvasStage).mockReset().mockResolvedValue(jpeg);
    if(mode==='failed_render')jest.mocked(renderCanvasStage).mockRejectedValue(new Error('private internal details'));
    if(mode==='no_vision')delete process.env.CANVAS_PLATFORM_APPROVED_VISION_MODEL;
    const target={canvas_id:db.canvas,version:1};
    const draft={...target,...(mode==='sheet'?{seconds:[0,2.5,5]}:{second:2.5}),changes:[{old_text:'</main>',new_text:`<div class="cv-layer cv-text" data-layer-id="draft">${marker}</div></main>`}]};
    const missing=mode==='no_vision'||mode==='failed_render';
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
    expect(renderCanvasStage).toHaveBeenCalledTimes(mode==='no_vision'?0:1);
    const last=provider.mock.calls[3][0].messages.at(-1);
    if(mode==='batched_write')expect(JSON.stringify(provider.mock.calls[3][0].messages)).toContain('preview_pending');
    if(missing){
      expect(last.content).toContain(mode==='no_vision'?'vision_unavailable':'render_failed');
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