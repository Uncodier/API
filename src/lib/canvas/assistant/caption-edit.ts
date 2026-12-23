import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { fail, writeInput } from './contract';
import { captionSource, workspaceClip, type mapSpeech } from './timed-captions';

export const speechInput=z.object({mode:z.enum(['transcript','classic','bold']),layer_id:z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional()}).strict();
export const captionWrite=writeInput.options[1].extend({action:z.literal('apply_captions'),changes:writeInput.options[1].shape.changes.optional()});
export const captionWriter=z.discriminatedUnion('action',[...writeInput.options,captionWrite]);
export type StagedCaptions={lines:ReturnType<typeof mapSpeech>;style:'classic'|'bold';layer:string};

// Preserve per-action requirements in describe, not just a union of property names.
export function toolParameters(schema:z.ZodTypeAny):Record<string,any> {
  const json=zodToJsonSchema(schema,{$refStrategy:'none'}) as Record<string,any>;
  const choices=json.anyOf??json.oneOf;
  if(!Array.isArray(choices))return json;
  const properties:Record<string,any>={},actions:string[]=[];
  for(const choice of choices)for(const sub of choice.anyOf??choice.oneOf??[choice]){
    Object.assign(properties,sub.properties);if(sub.properties?.action?.const)actions.push(sub.properties.action.const);
  }
  if(actions.length)properties.action={type:'string',enum:[...new Set(actions)]};
  return {type:'object',properties,required:['action'],additionalProperties:false,anyOf:choices};
}

export function combinedSource(row:{html:string},input:z.infer<typeof captionWrite>,captions:StagedCaptions,layers:string[],operation:string) {
    let source=row.html;
    for(const {old_text,new_text} of input.changes??[]) {
      const pos=source.indexOf(old_text);
      if(pos<0 || source.lastIndexOf(old_text)!==pos)fail('patch_conflict');
      source=source.slice(0,pos)+new_text+source.slice(pos+old_text.length);
      if(Buffer.byteLength(source)>262144)fail('payload_too_large');
    }
    const original=workspaceClip(row.html,captions.layer,layers),edited=workspaceClip(source,captions.layer,layers);
    if(row.html.slice(original.clip.range.start,original.clip.range.end)!==source.slice(edited.clip.range.start,edited.clip.range.end))fail('invalid_binding');
    return captionSource(edited.doc,captions.lines,captions.style,operation);
 }

/** A narrow affirmative command in the current user message, not tool arguments,
 * selection, source text, history or a model's interpretation of permission.
 * Unknown qualifications and questions require a new explicit request. */
export function speechConsent(message:string):'transcript'|'captions'|undefined {
  const text=message.normalize('NFKD').replace(/\p{M}/gu,'').trim().toLowerCase()
    .replace(/\s+/g,' ').replace(/[.!]+$/,'').replace(/^(?:please|por favor),? /,'')
    .replace(/^(?:repeat my (?:previous )?instruction|vuelve a ejecutar mi indicacion|repite mi indicacion), /,'');
  if(/^(?:transcribe (?:the |this |my )?(?:video|clip|audio)|transcribe (?:el |este |mi )?(?:video|audio|clip)|transcribe)(?: please| por favor)?$/.test(text))return 'transcript';
  const command=/^(?:add|generate|create|agrega(?:me)?|anade(?:me)?|genera(?:me)?|crea(?:me)?) (?:new |timed |nuevos )?(?:captions|subtitles|subtitulos)(?: (?:to (?:the|my|this)|al|a mi|a este) (?:video|clip))?/;
  const match=text.match(command);
  if(!match)return;
  const rest=text.slice(match[0].length);
  if(!rest || /^(?: please| por favor)$/.test(rest))return 'captions';
  if(/^,? (?:and|y) (?:add |mete |agrega )?(?:small |pequenas )?(?:explanatory )?(?:animations|animaciones)(?: explicativas)?(?: on top| at the top| encima de la cabeza| en la parte superior(?: explicando lo que hablo en el video)?)?$/.test(rest))return 'captions';
}
