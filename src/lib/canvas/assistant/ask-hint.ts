import { z } from 'zod';
import { parseScreenContextHint, type ScreenContextHint } from '../screen-context';
import { fail, uuid, version } from './contract';

const wire = z.object({canvas_id:uuid, version, read_only:z.boolean(), selection:z.array(z.unknown()).max(16),
  video_layer:z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
  omit_selection:z.literal(true).optional(),
  playhead_ms:z.number().int().min(0).max(7_200_000).optional()}).strict();
export type AskCanvasContext = {hint:ScreenContextHint; readOnly:boolean; videoLayer?:string;omitSelection?:true};

/** Selectors narrow a request, never grant access. Invalid selectors cannot downgrade to an unbound search. */
export function parseAskCanvasHint(raw:unknown): AskCanvasContext | undefined {
  if (raw === undefined) return;
  const parsed = wire.safeParse(raw);
  if (!parsed.success) fail('invalid_input');
  const {canvas_id:id,version:v,read_only:readOnly,selection,playhead_ms,video_layer:videoLayer} = parsed.data;
  if (videoLayer && readOnly) fail('invalid_input');
  if (parsed.data.omit_selection && (videoLayer || selection.length || playhead_ms!==undefined))fail('invalid_input');
  try {
    const hint = parseScreenContextHint({schema_version:1,screen_key:'canvases',resource:{kind:'canvas',id,version:v},selection,
      view:{mode:'design',...(playhead_ms !== undefined && {playhead_ms})}});
    return {hint,readOnly,...(videoLayer && {videoLayer}),...(parsed.data.omit_selection && {omitSelection:true})};
  } catch { fail('invalid_input'); }
}
