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

it('ordinary Ask reviews a private Canvas draft at an explicit second without publishing its pixels or draft source',async()=>{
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
    jest.mocked(renderCanvasStage).mockResolvedValue(jpeg);
    const target={canvas_id:db.canvas,version:1};
    const draft={...target,second:2.5,changes:[{old_text:'</main>',new_text:`<div class="cv-layer cv-text" data-layer-id="draft">${marker}</div></main>`}]};
    const provider=jest.fn().mockResolvedValueOnce(nativeBatch(['resolve_canvas_by_title',{title:db.title}]))
      .mockResolvedValueOnce(nativeBatch(['read_canvas',target])).mockResolvedValueOnce(nativeBatch(['preview_canvas',draft]))
      .mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',content:'Draft reviewed at 2.5 seconds.'}}]});
    (createOpenRouterClient as jest.Mock).mockReturnValue({chat:{completions:{create:provider}}});
    const response=await POST(new NextRequest('https://api.example.invalid/api/robots/instance/assistant',{method:'POST',
      headers:{Authorization:`Bearer ${db.token}`},body:JSON.stringify({instance_id:instance,site_id:site,request_id:randomUUID(),
        message:`Review a draft heading at 2.5 seconds in ${db.title}. Do not save.`})}));
    const wire=await response.text();
    expect(wire).toContain('Draft reviewed at 2.5 seconds.');
    expect(renderCanvasStage).toHaveBeenCalledTimes(1);
    const last=provider.mock.calls[3][0].messages.at(-1);
    expect(last.content[0].text).toMatch(/unsaved draft.*2.5 s/);
    expect(last.content[1].image_url.url).toBe('data:image/jpeg;base64,'+jpeg.toString('base64'));
    const delivered=wire+JSON.stringify(db.published.mock.calls);
    expect(delivered).not.toContain(jpeg.toString('base64'));expect(delivered).not.toContain(marker);
    expect(checkpointAssistantRecovery).not.toHaveBeenCalled();expect(db.versions).toHaveLength(1);
  }finally{process.env=env;jest.restoreAllMocks();}
});