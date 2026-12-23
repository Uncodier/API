import { randomBytes,randomUUID } from 'node:crypto';
import { POST as send } from '@/app/api/robots/instance/assistant/screen/route';
import { POST as status } from '@/app/api/robots/instance/assistant/screen/status/route';
import { POST as history } from '@/app/api/robots/instance/assistant/screen/history/route';
import { executeScreenSession } from '@/app/api/robots/instance/assistant/screen/request-session';
import { delegatedStore } from '../store';
import { ScreenError } from '../contract';
import { available,isolatedStore } from './postgres-fixture';
import type { ScreenSession } from '../session';

// Only the credential transport and provider are substituted. The actual
// HTTP handlers, scopes, sessions, writes and terminals run on disposable PG.
jest.mock('../store',()=>({...jest.requireActual('../store'),delegatedStore:jest.fn()}));
jest.mock('@/app/api/robots/instance/assistant/screen/request-session',()=>({executeScreenSession:jest.fn()}));
const site=randomUUID(),actor=randomUUID(),db=isolatedStore(site,actor),text='  Saved private card prompt  ';
const req=(value:unknown)=>new Request('https://api.example.invalid/',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(value)});
const ref=(instance_id:string,instance_node_id:string,request_id:string)=>({site_id:site,instance_id,instance_node_id,request_id});
const hint=(id:string,asset?:string)=>({schema_version:1,screen_key:'contentCreator',resource:{kind:'canvas',id,version:1},
  selection:asset?[{kind:'asset',id:asset}]:[],view:{mode:'design'}});
async function fixture(asset?:string) {
  const store=db.store(),instance=randomUUID(),node=randomUUID(),id=(await store.rpc('canvas_command',{p_site_id:site,p_operation_id:randomUUID(),
    p_command:{action:'create',title:'Fixture',html:'original'}})).canvas_id;
  db.db(`INSERT INTO remote_instances(id,site_id,user_id,created_by) VALUES ('${instance}','${site}','${actor}','${actor}');
    INSERT INTO instance_nodes(id,site_id,instance_id,type,settings,prompt) VALUES ('${node}','${site}','${instance}','generate-canvas',
    '{"canvas_target":{"canvas_id":"${id}","base_version":1}}','${JSON.stringify({text})}');`);
  const clock=()=>JSON.parse(db.db(`SELECT to_jsonb(updated_at) FROM instance_nodes WHERE id='${node}'`)) as string;
  const address=ref(instance,node,randomUUID()),stamp=clock(),screen=hint(id,asset);
  const host={site_id:site,instance_id:instance,instance_node_id:node,screen_key:screen.screen_key,resource:screen.resource};
  return {store,id,node,address,clock,stamp,host,body:{...address,message:text,node_run_updated_at:stamp,screen_context:screen}};
}
const edit=async(s:ScreenSession)=>{
  const target=s.request.hint!.resource as {id:string;version:number};
  await s.read({canvas_id:target.id});return s.write({canvas_id:target.id,action:'replace',expected_version:target.version,html:'changed'});
};
(available?describe:describe.skip)('private screen HTTP/SQL lifecycle',()=>{
  const original=process.env.ENCRYPTION_KEY;
  beforeAll(()=>{process.env.ENCRYPTION_KEY=randomBytes(32).toString('hex');db.start();});
  afterAll(()=>{db.stop();if(original===undefined) delete process.env.ENCRYPTION_KEY;else process.env.ENCRYPTION_KEY=original;});
  beforeEach(()=>{jest.resetAllMocks();jest.mocked(delegatedStore).mockResolvedValue(db.store());});
  it('rejects a stale clock or forged prompt before inference and cannot turn a pane terminal into a card Run',async()=>{
    const {address,body,clock,node,stamp}=await fixture();
    for(const delta of [{message:text.trim()},{node_run_updated_at:'2000-01-01T00:00:00Z'}]) {
      expect((await send(req({...body,...delta}))).status).toBe(409);
    }
    expect(executeScreenSession).not.toHaveBeenCalled();expect(db.db(`SELECT count(*) FROM screen_turn_private.turns WHERE request_id='${address.request_id}'`)).toBe('0');
    jest.mocked(executeScreenSession).mockImplementation(async()=>({text:'private answer'}));
    const pane={...body,node_run_updated_at:undefined};expect((await send(req(pane))).status).toBe(200);
    const replay=await status(req(address));const envelope=await replay.json();expect(replay.status).toBe(200);
    expect(envelope).toMatchObject({success:true,status:'completed',replayed:true});expect(envelope).not.toHaveProperty('text');expect(envelope).not.toHaveProperty('node_run_updated_at');
    const collision=await send(req(body));expect(collision.status).toBe(409);expect((await collision.json()).execution_started).toBe(true);expect(executeScreenSession).toHaveBeenCalledTimes(1);
    db.db(`UPDATE instance_nodes SET updated_at='${stamp}',prompt=prompt WHERE id='${node}'`);
    expect(clock()).not.toBe(stamp);expect((await send(req({...body,request_id:randomUUID()}))).status).toBe(409);
  });
  it('keeps an uncertain speech outcome unknown on status and replay',async()=>{
    const {address,body}=await fixture();
    jest.mocked(executeScreenSession).mockRejectedValueOnce(new ScreenError('transcription_unconfirmed'));
    expect((await send(req(body))).status).toBe(503);
    for(const response of [await status(req(address)),await send(req(body))]) {
      expect(await response.json()).toMatchObject({status:'unknown',success:false,replayed:true});
    }
    expect(executeScreenSession).toHaveBeenCalledTimes(1);
  });
  it('a saved effect is running until terminal; provider failure reconciles as failed_after_write, no private reply or redispatch',async()=>{
    const {address,body,id,stamp}=await fixture();
    let running:any;
    jest.mocked(executeScreenSession).mockImplementation(async s=>{await edit(s);const res=await status(req(address));running={http:res.status,...await res.json()};throw new ScreenError('unavailable');});
    const result=await send(req(body));expect(result.status).toBe(503);expect((await result.json()).execution_started).toBe(true);
    expect(running).toMatchObject({http:202,status:'running',success:false,receipt:{canvas_id:id,version:2}});
    for(const get of [()=>status(req(address)),()=>send(req(body))]){
      const res=await get();expect(res.status).toBe(202);const value=await res.json();
      expect(value).toMatchObject({status:'failed_after_write',success:false,replayed:true,node_run_updated_at:stamp,receipt:{canvas_id:id,version:2}});
      expect(value).not.toHaveProperty('text');
    }
    expect(executeScreenSession).toHaveBeenCalledTimes(1);
    expect(()=>db.as(`INSERT INTO screen_turn_private.terminals VALUES ('${site}','${actor}','${randomUUID()}','completed')`)).toThrow(/permission denied/);
    expect(()=>db.as('SELECT * FROM screen_turn_private.turns')).toThrow(/permission denied/);
    expect(db.db("SELECT pg_has_role('authenticated','screen_turn_runtime','MEMBER')")).toBe('f');
  });
  it('checks original access on rebind, read-only history and reload; strips answers, fingerprints, actor IDs, and revoked items',async()=>{
    const asset=randomUUID();db.db(`INSERT INTO assets VALUES('${asset}','${site}','Private asset','video/mp4')`);
    const {store,node,body,address,host,stamp,id}=await fixture(asset);
    let duplicate:any;
    jest.mocked(executeScreenSession).mockImplementation(async s=>{
      duplicate=await send(req({...body,request_id:randomUUID()}));await edit(s);return {text:'private finish'};
    });
    const done=await send(req(body));expect(done.status).toBe(200);expect(await done.json()).toMatchObject({status:'completed',text:'private finish',receipt:{version:2}});
    expect(duplicate.status).toBe(409);expect(executeScreenSession).toHaveBeenCalledTimes(1);
    // Real web success may have advanced the saved node binding before poll.
    db.db(`UPDATE instance_nodes SET settings=jsonb_set(settings,'{canvas_target,base_version}','2'),status='completed' WHERE id='${node}'`);
    for(const read of [()=>status(req(address)),()=>send(req(body))]){
      const res=await read();expect(res.status).toBe(200);const out=await res.json();
      expect(out).toMatchObject({success:true,replayed:true,status:'completed',resource:{kind:'canvas',id,version:1},node_run_updated_at:stamp,receipt:{version:2}});
      for(const k of ['text','owner_hash','fingerprint','actor','message'])expect(out).not.toHaveProperty(k);
    }
    const log=await history(req(host));expect(log.status).toBe(200);const {items}=await log.json();expect(items).toHaveLength(1);expect(items[0].request_id).toBe(address.request_id);
    expect((await (await history(req({...host,resource:{...host.resource,version:2}}))).json()).items).toEqual([]);
    expect((await history(req({...host,message:'Not allowed'}))).status).toBe(400);
    jest.mocked(delegatedStore).mockResolvedValue(db.store(randomUUID()));expect((await history(req(host))).status).not.toBe(200);
    jest.mocked(delegatedStore).mockResolvedValue(store);db.db(`DELETE FROM assets WHERE id='${asset}'`);
    expect((await (await history(req(host))).json()).items).toEqual([]);expect((await status(req(address))).status).not.toBe(200);
    expect(executeScreenSession).toHaveBeenCalledTimes(1);
  });
});
