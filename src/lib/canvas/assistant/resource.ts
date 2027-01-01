import { z } from 'zod';
import type { ResourceRegistration } from '../../tools/resource-binding';
import { parseAskCanvasHint, type AskCanvasContext } from './ask-hint';
import { canvasOperation } from './operation';
import { savedReceipt } from './contract';

const selector=z.object({
  type:z.literal('canvas'),id:z.string().uuid(),version:z.number().int().positive(),
  read_only:z.boolean(),selection:z.array(z.unknown()).max(16),
  metadata:z.object({playhead_ms:z.number().optional(),video_layer:z.string().optional(),omit_selection:z.literal(true).optional()}).strict().optional(),
}).strict();

export const canvasResource:ResourceRegistration={
  binding:'canvas', operation:canvasOperation,
  evidence(receipt,args) {
    const saved=savedReceipt(receipt,String(receipt.canvas_id));
    const command=typeof args==='string'?JSON.parse(args):args;
    return {action:command.action,ids:saved.changed?[saved.canvas_id]:[],revision:saved.version,
      changed:saved.changed,confirmed:saved.changed,preview:false};
  },
  parse(raw) {
    const {id,version,read_only,selection,metadata}=selector.parse(raw);
    return parseAskCanvasHint({canvas_id:id,version,read_only,selection,...metadata});
  },
  async open(request,scope,target) {
    const {createNativeCanvasTools}=await import('./native');
    const {reasoningEffort,...toolScope}=scope;
    const catalog=await createNativeCanvasTools(request,{...toolScope,context:target as AskCanvasContext|undefined});
    return {...catalog,vision:async(route,model,rows)=>{
      if(!catalog.hasMediaSample())return;
      const {privateVisualMessages}=await import('./media-vision');
      return privateVisualMessages(catalog,route,model,rows,reasoningEffort);
    }};
  },
  notice(receipt) {
    const version=receipt.version;
    if(typeof version!=='number'||!Number.isSafeInteger(version)||version<1)return 'Resource operation verified.';
    return receipt.changed ? `Robots saved resource revision ${version}.` : `Resource revision ${version} was unchanged.`;
  },
};
