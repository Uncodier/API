import { z } from 'zod';
import { parseScreenContextHint, type ScreenContextHint } from '../screen-context';
import { fail, uuid, version } from './contract';

const speech = z.object({layer:z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),mode:z.enum(['transcript','bold','classic'])}).strict();
const wire = z.object({canvas_id:uuid, version, read_only:z.boolean(), selection:z.array(z.unknown()).max(16),speech:speech.optional(),
  playhead_ms:z.number().int().min(0).max(7_200_000).optional()}).strict();
export type AskCanvasContext = {hint:ScreenContextHint; readOnly:boolean; speech?:z.infer<typeof speech>};

/** Selectors narrow a request, never grant access. Invalid selectors cannot downgrade to an unbound search. */
export function parseAskCanvasHint(raw:unknown): AskCanvasContext | undefined {
  if (raw === undefined) return;
  const parsed = wire.safeParse(raw);
  if (!parsed.success) fail('invalid_input');
  const {canvas_id:id,version:v,read_only:readOnly,selection,playhead_ms,speech} = parsed.data;
  if (speech && readOnly) fail('invalid_input');
  try {
    const hint = parseScreenContextHint({schema_version:1,screen_key:'canvases',resource:{kind:'canvas',id,version:v},selection,
      view:{mode:'design',...(playhead_ms !== undefined && {playhead_ms})}});
    return {hint,readOnly,...(speech && {speech})};
  } catch { fail('invalid_input'); }
}
