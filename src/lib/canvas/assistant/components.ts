import {z} from 'zod';
import {escapeText,validateKeys,type CanvasKey} from '../model-types';
import {fail} from './contract';

const recipes=['command','result_row','message','connection','converge','parallax','reveal','isometric_stack'] as const;
export const componentInput=z.object({
  recipe:z.enum(recipes).optional().describe('Omit to list editable components.'),
  id:z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/).optional(),
  width:z.number().int().min(320).max(16384).optional(),height:z.number().int().min(240).max(16384).optional(),
  start_ms:z.number().int().min(0).max(7199800).optional(),duration_ms:z.number().int().min(200).max(7200000).optional(),
  label:z.string().trim().min(1).max(90).regex(/^[^\x00-\x1f]+$/).optional(),
  detail:z.string().trim().min(1).max(48).regex(/^[^\x00-\x1f]+$/).optional(),
  accent:z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),count:z.number().int().min(1).max(24).optional(),
  safe_margin:z.number().min(0).max(0.2).optional().describe('Fraction of the shorter edge reserved around icon tracks. Defaults to 0.04.'),
  overscan:z.boolean().optional().describe('Only enable for intentional offstage travel.'),
  tokens:z.object({primary_color:z.string().regex(/^#[a-f0-9]{6}$/i).optional(),secondary_color:z.string().regex(/^#[a-f0-9]{6}$/i).optional(),
    accent_color:z.string().regex(/^#[a-f0-9]{6}$/i).optional(),background_color:z.string().regex(/^#[a-f0-9]{6}$/i).optional(),
    surface_color:z.string().regex(/^#[a-f0-9]{6}$/i).optional(),primary_font:z.string().regex(/^[a-zA-Z][a-zA-Z0-9 ,_-]{0,62}$/).optional(),
    secondary_font:z.string().regex(/^[a-zA-Z][a-zA-Z0-9 ,_-]{0,62}$/).optional()}).strict().optional(),
}).strict();
export const componentDescription='List or compile Canvas recipes at stage width/height into editable HTML/SVG or clip-local motion tracks. Pass real copy for UI; apply tracks to authorized sibling layers. No asset access or save.';

/** Deterministic, unit-scaled, editable tracks. Each plane gets a different
 * projected size, travel, phase and arrival time. No executable author code. */
export function compileComponent(raw:unknown,brand?:Record<string,string>){
  const defaults=componentInput.shape.tokens.safeParse(brand);
  const parsed=componentInput.safeParse(raw);if(!parsed.success)fail('invalid_input');
  const {recipe,id='component',width:w=1920,height:h=1080,start_ms:start=0,duration_ms:span=3000,
    label,detail,count=6,safe_margin=0.04,overscan=false}=parsed.data;
  const tokens={...(defaults.success?defaults.data:{}),...parsed.data.tokens};
  const accent=parsed.data.accent??tokens.accent_color??'#9bd5ff';
  const base=tokens.surface_color??tokens.primary_color??'#1b2027';
  const font=tokens.primary_font??'system-ui';
  const ink=(color:string)=>{
    const [r,g,b]=[1,3,5].map(i=>parseInt(color.slice(i,i+2),16)/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4);
    return r*.2126+g*.7152+b*.0722>0.179?'#000000':'#ffffff';
  };
  if(!recipe)return {recipes,usage:'UI: label and optional detail. Motion: count for converge/parallax. Set stage dimensions, start_ms and duration_ms. Check fit and unique IDs before use.'};
  if(start+span>7200000)fail('invalid_input');
  const px=Math.round,unit=Math.min(w/16,h/9),last=span-1;
  const layer=(suffix:string,kind:string,x:number,y:number,width:number,height:number,keys:CanvasKey[],body:string)=>{
    if(!validateKeys(keys,span))fail('invalid_input');
    return `<div class="cv-layer cv-${kind}" data-layer-id="${id}${suffix}" data-in="${start}" data-out="${start+span}" style="--x:${px(x)}px;--y:${px(y)}px;--w:${px(width)}px;--h:${px(height)}px" data-keys='${JSON.stringify(keys)}'>${body}</div>`;
  };
  if(recipe==='converge' || recipe==='parallax'){
    const tracks=Array.from({length:count},(_,i)=>{
      const plane=i%3,depth=0.65+plane*0.28,angle=i*2.39996;
      const size=px(unit*depth),radius=0.21+0.22*(i+1)/count;
      const x=px(w*(0.5+radius*Math.cos(angle))-size/2),y=px(h*(0.5+radius*Math.sin(angle))-size/2);
      const pose=(t:number,cx:number,cy:number,scale:number):CanvasKey=>{
        const side=px(size*scale);
        const margin=Math.ceil(Math.min(w,h)*safe_margin);
        const fit=(center:number,edge:number)=>overscan?px(center-side/2):Math.max(margin,Math.min(edge-margin-side,px(center-side/2)));
        return {t:px(last*t),x:fit(cx,w),y:fit(cy,h),w:side,h:side,ease:'ease-in-out'};
      };
      const cx=x+size/2,cy=y+size/2,shift=unit*depth,delay=0.18*i/count;
      const keys:CanvasKey[]=recipe==='converge'?[pose(0,cx,cy,1),pose(0.3+delay,cx+shift/3,cy-shift/3,1.08),
        {...pose(0.76+delay,w/2,h/2,0.36),opacity:1},{t:last,opacity:0,ease:'ease-out'}]:
        [pose(0,cx,cy,1),pose(0.4+delay,cx-shift,cy+shift/3,1.15),pose(1,cx+shift/2,cy-shift/2,1)];
      if(!validateKeys(keys,span))fail('invalid_input');
      return {plane,index:i,keys};
    });
    return {recipe,start_ms:start,end_ms:start+span,tracks,usage:'Assign one keys array per square icon, as data-keys JSON. Back planes first. Simulated depth, not native 3D.'};
  }
  const appear=(y:number):CanvasKey[]=>[{t:0,y:px(y+unit*0.65),opacity:0},{t:px(last*0.22),y:px(y-unit*0.04),opacity:1,ease:'ease-out'},
    {t:px(last*0.32),y:px(y),ease:'ease-in-out'}];
  if(recipe==='isometric_stack'){
    const side=4*unit,x=(w-side)/2,y=h/2-unit;
    const layers=Array.from({length:3},(_,i)=>{
      const top=px(y-i*unit*0.8),delay=px(last*i*0.09);
      const keys:CanvasKey[]=[{t:0,y:px(y+unit),opacity:0},...(delay?[{t:delay,y:px(y+unit),opacity:0}]:[]),{t:px(last*0.46)+delay,y:top,opacity:1,ease:'ease-out'},
        {t:last,y:top-px(unit*0.18*(i+1)),ease:'ease-in-out'}];
      const body=`<svg width="100%" height="100%" viewBox="0 0 400 240"><path fill="#49575a" d="M0 100L200 200L400 100V140L200 240L0 140Z"/><path fill="#253034" d="M200 200L400 100V140L200 240Z"/><path fill="${i===2?accent:i===1?'#f7f6f2':'#85938f'}" d="M0 100L200 0L400 100L200 200Z"/></svg>`;
      return layer(`-${i}`,'svg',x,top,side,side*0.6,keys,body);
    });
    return {recipe,html:layers.join(''),depth:'2.5D'};
  }
  if(recipe==='connection'){
    const y=h/2,side=unit/4;
    const line=layer('-rail','svg',w*0.15,y-unit/2,w*0.7,unit,[],`<svg width="100%" height="100%"><line x1="0" y1="50%" x2="100%" y2="50%" stroke="${accent}" stroke-width="3"/></svg>`);
    const pulse=layer('-pulse','html',w*0.15-side/2,y-side/2,side,side,[{t:last,x:px(w*0.85-side/2),ease:'ease-in-out'}],`<div style="width:100%;height:100%;border-radius:50%;background:${accent}"></div>`);
    return {recipe,html:line+pulse};
  }
  if(!label)fail('invalid_input');
  const y=h/2-unit,title=escapeText(label),note=escapeText(detail??'');
  const type=`font-family:${font},sans-serif;font-size:${px(unit*0.36)}px;font-weight:500;line-height:1.2`;
  const row=`${type};display:flex;align-items:center;justify-content:space-between;gap:${px(unit*0.25)}px;width:100%;height:100%;padding:${px(unit*0.32)}px`;
  const surface=`background:${base};color:${ink(base)};border-radius:${px(unit*0.28)}px`;
  const icon=(path:string)=>`<svg width="${px(unit*0.56)}" height="${px(unit*0.56)}" viewBox="0 0 32 32"><path d="${path}" fill="none" stroke="${accent}" stroke-width="3"/></svg>`;
  const sub=note?`<div style="font-size:${px(unit*0.26)}px;margin:${px(unit*0.12)}px 0 0">${note}</div>`:'';
  if(recipe==='command'){
    const body=`<div style="${row};${surface}"><div style="width:87%"><strong>${title}</strong>${sub}</div>${icon('M3 5L29 16L3 27L9 16ZM9 16H29')}</div>`;
    return {recipe,html:layer('','html',w*0.12,y,w*0.76,2*unit,appear(y),body)};
  }
  if(recipe==='result_row'){
    const body=`<div style="${row};${surface}">${icon('M5 15L12 22L27 7')}<strong style="width:58%">${title}</strong><span style="color:${accent}">${note}</span></div>`;
    return {recipe,html:layer('','html',w*0.1,y,w*0.8,1.45*unit,appear(y),body)};
  }
  if(recipe==='message'){
    const body=`<div style="${row};background:${accent};color:${ink(accent)};border-radius:${px(unit*0.55)}px ${px(unit*0.55)}px ${px(unit*0.55)}px 0"><div>${title}${sub}</div></div>`;
    return {recipe,html:layer('','html',w*0.08,y,w*0.58,2*unit,appear(y),body)};
  }
  const size=px(unit*(label.length>60?0.46:label.length>32?0.58:0.72));
  const height=px(Math.min(h*0.75,Math.max(2*unit,Math.ceil(label.length*size*0.72/(w*0.84))*size*1.2+unit*0.7)));
  const top=(h-height)/2;
  const body=`<div style="${type};text-align:center;color:${accent}"><strong style="font-family:${tokens.secondary_font??font},sans-serif;font-size:${size}px">${title}</strong>${sub}</div>`;
  return {recipe,html:layer('','html',w*0.08,top,w*0.84,height,appear(top),body)};
}