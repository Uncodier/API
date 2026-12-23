import {randomUUID} from 'node:crypto';
import {parseAskCanvasHint} from '@/lib/canvas/assistant/ask-hint';
const pin=randomUUID();
it('passes only an immutable selector, including a read-only current head, never accepts authored input as a hint',()=>{
  const raw={canvas_id:pin,version:3,read_only:true,selection:[{kind:'layer',id:'clip'}],playhead_ms:0};
  expect(parseAskCanvasHint(raw)).toEqual({readOnly:true,hint:{schema_version:1,screen_key:'canvases',resource:{kind:'canvas',id:pin,version:3},selection:raw.selection,view:{mode:'design',playhead_ms:0}}});
  for(const extra of [{html:'not metadata'},{selection:[{kind:'layer',id:'clip',transcript:'private'}]},{read_only:undefined},{version:0}])expect(()=>parseAskCanvasHint({...raw,...extra})).toThrow();
  expect(parseAskCanvasHint(undefined)).toBeUndefined();
});

it('never infers an editor pin from arbitrary text or a host label',()=>{
  for(const value of ['List my drafts',`/canvas/${pin}`,{host_screen:{key:'canvases'}},'HTML Canvas']) {
    expect(()=>parseAskCanvasHint(value)).toThrow();
  }
});
