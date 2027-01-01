import { createHash, randomBytes, randomUUID } from 'node:crypto';

export const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const nonce = () => randomBytes(24).toString('base64url');

/** Separate the ordinary Ask journal from the delegated actor's RPCs. No database or network. */
export function askStorage(siteId: string, instanceId: string) {
  const actor = randomUUID(), canvas = randomUUID(), asset = randomUUID();
  const token = [nonce(), Buffer.from(JSON.stringify({role:'authenticated',sub:actor})).toString('base64url'), nonce()].join('.');
  const title = 'Showcase v 13', speech = `Fixture speech ${randomUUID()}`, sourceMarker = randomUUID();
  const source = `<main class="cv-stage" data-cv-runtime="1" data-width="640" data-height="480" data-duration-ms="6000"><div class="cv-layer cv-video" data-layer-id="take"><video data-asset-id="${asset}"></video></div><!--${sourceMarker}--></main>`;
  const excerpt = {id:randomUUID(),kind:'transcript',text:speech,source_from_ms:31000,source_to_ms:32500,timeline_from_ms:800,timeline_to_ms:2300};
  const locator = `not-for-inference/${randomUUID()}`;
  const history:string[]=[];
  const listing:{canvas_id:string;title:string;head_version:number}[]=[];
  const versions = [source], instance = {id:instanceId,site_id:siteId,user_id:actor,status:'running'};
  const auth = {getUser: jest.fn(async (bearer: string) => ({data:{user:bearer === token ? {id:actor,role:'authenticated',is_anonymous:false} : null},error:null}))};
  const state = {actionId:'', ownerHash:'', requestId:'', digest:'', status:'running', media:true, journalAvailable:true, revokeAfterCommit:false, owner:false, canCreate:false, blockedScreens:[] as string[]};
  const saved = {saved:true,changed:true,canvas_id:canvas,version:2,editor_path:`/canvas/${canvas}?version=2`};
  const journal=new Map<string,typeof saved>();
  const published = jest.fn(async (_record: unknown) => ({error:null}));
  const insertAction = jest.fn(async (row: any) => {
    if (state.actionId === row.actionId) throw Object.assign(Error('Duplicate'),{code:'23505'});
    history.push(row.message);
    state.actionId = row.actionId;
    state.requestId = row.details.request_id;state.digest = row.details.ask_request_sha256;
    state.ownerHash = row.details.assistant_owner_hash;
    return {id:row.actionId};
  });
  const query = (data: unknown) => {
    const q: any = {maybeSingle:async()=>({data,error:null}),single:async()=>({data,error:null})};
    for (const method of ['eq','select','abortSignal','is']) q[method] = () => q;
    return q;
  };
  // Ordinary auth/access reads, numeric context metrics and the shared safe notice. No Canvas access here.
  const ordinary = {auth, rpc:(name:string, args: any) => {
    if (name === 'record_instance_context_usage' || name === 'record_instance_context_breakdown') {
      return { data: null, error: null };
    }
    if(name==='assistant_read_records' && args.p_site_id===siteId && args.p_query_embedding===null)
      return {data:{success:true,data:{total:0,records:[]}},error:null};
    if (name !== 'site_user_has_effective_access') throw Error(`Unexpected public RPC: ${name}`);
    return {abortSignal:async()=>({data:args.p_site_id===siteId && args.p_user_id===actor,error:null})};
  }, from:(table:string) => {
    switch (table) {
      case 'remote_instances': return query(instance);
      case 'instance_context_state': return query(null);
      case 'instance_plans': {const q=query([]);q.order=()=>q;q.limit=async()=>({data:[],error:null});return q;}
      case 'sites': return query({user_id:state.owner ? actor : instanceId});
      case 'site_ownership': return query(null);
      case 'site_members': return query({role:'collaborator',blocked_screens:state.blockedScreens});
      case 'instance_logs': {
        const q=query({id:state.actionId,request_id:state.requestId,digest:state.digest,status:state.status});
        q.insert=published;q.in=q.order=()=>q;
        q.limit=async()=>({data:history.map((message,index)=>({id:index===history.length-1?state.actionId:randomUUID(),created_at:new Date(1000*index).toISOString(),
          user_id:actor,trusted_user_action:true,log_type:'user_action',message,details:{}})).reverse(),error:null});
        return q;
      }
      default: throw Error(`Unexpected public table: ${table}`);
    }
  }};
  let clip: {info:Record<string,unknown>} | undefined;
  const installVideo=(bytes:Buffer)=>{
    const hash=createHash('sha256').update(bytes).digest('hex');
    clip={info:{id:asset,digest:hash,mime:'video/mp4',bytes:bytes.length,object_id:randomUUID(),object_version:'1'}};
    versions[0]=source.replace(`><video data-asset-id="${asset}"></video>`,` data-workspace-video="${asset}:${hash}" data-in="0" data-out="3000">`);
    state.media=false;
    // Interrupt the first GET, then serve just the missing bytes to the real reader.
    const url=`https://db.example.invalid/storage/v1/object/canvas-sources/${siteId}/${asset}/${hash}.mp4`;
    const ranges=['bytes=0-'+(bytes.length-1),'bytes=1024-'+(bytes.length-1)];
    for(const start of [0,1024])jest.mocked(globalThis.fetch).mockImplementationOnce(async (target,init)=>{
      if(String(target)!==url || new Headers(init?.headers).get('Authorization')!==`Bearer ${token}`)throw Error('Unexpected media');
      const part=start===0?bytes.subarray(0,1024):bytes.subarray(start);
      return new Response(new Uint8Array(part),{status:206,headers:{'Content-Range':`bytes ${start}-${bytes.length-1}/${bytes.length}`}});
    });
    return ranges.map(range=>({url,method:'GET',range}));
  };
  const rpc = jest.fn(async (name:string, args:any) => {
    const ok = (data:unknown) => ({data,error:null});
    const denied = {data:null,error:{code:'42501'}};
    if (args.p_site_id !== siteId || state.blockedScreens.includes('canvases')) return denied;
    if (['inspect_native_canvas','write_native_canvas'].includes(name) && (!state.ownerHash ||
        digest(args.p_owner) !== state.ownerHash || args.p_instance_id !== instanceId || args.p_action_id !== state.actionId)) return denied;
    switch (name) {
      case 'inspect_native_canvas': return ok({actor_id:actor,site_id:siteId,instance_id:instanceId,action_id:state.actionId,assets:true,media:state.media});
      case 'canvas_workspace_videos':return clip && args.p_asset_ids?.[0]===asset ? ok([clip.info]):denied;
      case 'claim_native_canvas_audio':return clip && args.p_action_id===state.actionId && digest(args.p_owner)===state.ownerHash
        && args.p_canvas_id===canvas && args.p_version===1 ? ok({claimed:true,operation_id:randomUUID()}):denied;
      case 'canvas_collection': return ok({permissions:{insert:state.canCreate,update:true},items:listing,next_cursor:null});
      case 'native_canvas_title': return ok(args.p_title === title ? [{canvas_id:canvas,title,head_version:versions.length}] : []);
      case 'canvas_snapshot': {
        const version = args.p_version ?? versions.length, html = versions[version-1];
        if (!html || args.p_canvas_id !== canvas) return denied;
        return ok({canvas_id:canvas,version,head_version:versions.length,html,bytes:Buffer.byteLength(html),sha256:digest(html),
          duration_ms:6000,runtime_version:'1',archived_at:null,permissions:{update:true}});
      }
      case 'canvas_media_references': return args.p_canvas_id === canvas && args.p_version===1 && args.p_layer_id==='take' && state.media
        ? ok({status:'ready',coverage:[{from_ms:800,to_ms:2300}],items:[{...excerpt,private_locator:locator}],next_cursor:null}) : denied;
      case 'write_native_canvas': {
        const command = args.p_command, change = command.changes?.[0];
        const key=digest(`native-canvas-op:v2:${args.p_action_id}:${args.p_owner}:${args.p_call_key}`).slice(0,32);
        const commit=()=>{
          const receipt={...saved,version:versions.length,editor_path:`/canvas/${canvas}?version=${versions.length}`};
          journal.set(key,receipt);return ok(receipt);
        };
        if(clip && args.p_exact_title===null && command.action==='replace' && command.canvas_id===canvas && command.expected_version===versions.length){
          versions.push(command.html);return commit();
        }
        if (args.p_exact_title!==title || command.canvas_id!==canvas || command.expected_version!==versions.length ||
            command.action!=='patch' || !change || !versions.at(-1)!.includes(change.old_text)) return denied;
        versions.push(versions.at(-1)!.replace(change.old_text,change.new_text));
        return commit();
      }
      case 'canvas_operation': {
        if (state.revokeAfterCommit) state.media = false;
        const receipt=journal.get(args.p_operation_id.replaceAll('-',''));
        return receipt && state.journalAvailable ? ok(receipt) : denied;
      }
      default: throw Error(`Unexpected private RPC: ${name}`);
    }
  });
  const client = jest.fn((_url:string, _publicKey:string, options:any) => {
    if (options.global.headers.Authorization !== `Bearer ${token}`) throw Error('Missing original delegation');
    return {auth,rpc:(name:string,args:any)=>{
      if (name==='user_can') return Promise.resolve({data:args.p_site_id===siteId && args.p_command==='update',error:null});
      if (name==='read_workspace_screen_scope') return Promise.resolve({data:{actor_id:actor,site_id:siteId,role:'collaborator',location_restricted:false,blocked_screens:state.blockedScreens},error:null});
      const result=rpc(name,args);return Object.assign(result,{abortSignal:()=>result});
    },from:(table:string) => {
      if (table==='remote_instances') return query(instance);
      if (table==='instance_logs') {
        const q=query({user_id:actor,canvas:state.ownerHash});q.limit=q.order=()=>q;return q;
      }
      if (table!=='canvases') throw Error(`Unexpected delegated table: ${table}`);
      const q=query(null); q.in=async(_key:string, ids:string[])=>({data:ids.filter(id=>id===canvas || listing.some(row=>row.canvas_id===id)).map(id=>({id})),error:null});return q;
    }};
  });
  return {installVideo,history,listing,actor,token,sourceMarker,source,asset,canvas,locator,excerpt,speech,title,versions,saved,state,insertAction,published,ordinary,client,rpc};
}
