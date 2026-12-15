import {randomUUID} from 'node:crypto';
import {MediaEvidence} from '../media-reader';
import type {ScreenStore} from '../store';
const site=randomUUID(),asset=randomUUID(),canvas=randomUUID(),id=randomUUID();
const html=`<main class="cv-stage" data-cv-runtime="1" data-width="640" data-height="480" data-duration-ms="5000"><div class="cv-layer cv-video" data-layer-id="clip"><video data-asset-id="${asset}"></video></div></main>`;
const row={html,sha256:'a'.repeat(64),canvas_id:canvas,version:2};
it('requires a readable evidence RPC for a real layer; pins current access before any further model delivery',async()=>{
  const rpc=jest.fn().mockRejectedValue(new Error('RPC not installed'));
  const reader=new MediaEvidence({rpc} as unknown as ScreenStore,site);
  expect(await reader.available(row,['clip'])).toBe(false);
  const projected={status:'partial',coverage:[{from_ms:0,to_ms:1000}],items:[{id,kind:'frame',width:640,height:480,source_from_ms:500,source_to_ms:500,timeline_from_ms:400,timeline_to_ms:400}],next_cursor:null};
  rpc.mockResolvedValue({...projected,items:[{...projected.items[0],object_key:'derivative/locator',url:'https://example.invalid/frame'}],debug:'private'});
  expect(await reader.available(row,['clip'])).toBe(true);
  const a={canvas_id:canvas,version:2,layer_id:'clip',from_ms:0,to_ms:1000};
  expect(await reader.read(a)).toEqual(projected);
  expect(rpc).toHaveBeenLastCalledWith('canvas_media_references',{p_site_id:site,p_canvas_id:canvas,p_version:2,p_layer_id:'clip',p_from_ms:0,p_to_ms:1000,p_cursor:null});
  rpc.mockRejectedValue(new Error('Revoked'));await expect(reader.recheck(true)).rejects.toThrow();
  await expect(reader.recheck(false)).rejects.toMatchObject({code:'forbidden'});
  expect(rpc.mock.calls.every(([name])=>name==='canvas_media_references')).toBe(true);
});
it('does not query or advertise another asset for absent or ambiguous authored layer IDs',async()=>{
  const rpc=jest.fn();const reader=new MediaEvidence({rpc} as unknown as ScreenStore,site);
  const duplicate=html.replace('</main>',`<span class="cv-layer" data-layer-id="clip"></span></main>`);
  expect(await reader.available({...row,html:duplicate},['clip'])).toBe(false);expect(rpc).not.toHaveBeenCalled();
});
