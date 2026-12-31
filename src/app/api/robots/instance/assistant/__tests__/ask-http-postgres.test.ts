import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { start } from 'workflow/api';
import { canToolPrincipalAccessSite, resolveToolRequestPrincipal } from '@/lib/security/tool-request-principal';
import { assistantInstanceAccess } from '@/lib/security/assistant-instance-access';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { askPostgres } from './helpers/ask-postgres';
import { POST } from '../route';
import { firstAskInstanceId } from '../ask-submission';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn() } }));
jest.mock('@/lib/security/tool-request-principal', () => ({ canToolPrincipalAccessSite: jest.fn(), resolveToolRequestPrincipal: jest.fn() }));
jest.mock('@/lib/security/assistant-instance-access', () => ({ assistantInstanceAccess: jest.fn(), assistantUserDatabase:jest.fn() }));
jest.mock('@/lib/connectors/account-access', () => ({ getVisibleConnector: async () => ({}) }));
jest.mock('@/lib/security/site-access', () => ({}));
jest.mock('@/lib/services/site-skill-access', () => ({}));
jest.mock('@/app/api/agents/tools/router/screen-access', () => ({ assertToolScreenAccess: async () => {} }));
jest.mock('../execution-routing', () => ({ admitAssistantRouting: async () => ({}), supportsAskEffort:async()=>true, validateAssistantInferenceAdmission: async () => true }));
jest.mock('../skill-selection', () => {
  const { z } = jest.requireActual('zod');
  return { assistantSkillSelectionSchema: z.object({ skill_mode: z.string().default('auto'), skill_slugs: z.array(z.string()).default([]) }),
    approvedCommunityImport: () => null, resolveAssistantSkillSelection: async () => ({ skills: [] }) };
});
jest.mock('workflow/api', () => ({ start: jest.fn() }));
jest.mock('../workflow', () => ({ runAssistantWorkflow: jest.fn() }));

const site = randomUUID(), user = randomUUID(), instance = randomUUID(), connector = randomUUID();
const base = { site_id: site, instance_id: instance, message: 'Summarize this note.', request_id: 'request-1' };
const post = (body: Record<string, unknown>, linked = false) => POST(new NextRequest(`https://example.test/api/robots/instance/assistant${linked ? '/connector' : ''}`, {
  method: 'POST', body: JSON.stringify(body),
}));
let db: ReturnType<typeof askPostgres>;
const count = (table: 'remote_instances' | 'instance_logs') => Number(db.query(`SELECT count(*) FROM ${table}`));
beforeAll(() => { db = askPostgres(); });
afterAll(() => { db?.stop(); });
beforeEach(() => {
  jest.clearAllMocks();
  db.query(`TRUNCATE sites,remote_instances,instance_logs; INSERT INTO sites VALUES ('${site}','${user}');
    INSERT INTO remote_instances(id,site_id,user_id,status) VALUES ('${instance}','${site}','${user}','running');`);
  jest.mocked(supabaseAdmin.from).mockImplementation(db.from as never);
  jest.mocked(resolveToolRequestPrincipal).mockResolvedValue({ internal: false, userSession: true, userId: user, siteId: null });
  jest.mocked(canToolPrincipalAccessSite).mockResolvedValue(true);
  jest.mocked(assistantInstanceAccess).mockResolvedValue(200);
  jest.mocked(require('@/lib/security/assistant-instance-access').assistantUserDatabase).mockReturnValue({
    rpc:async(name:string)=>({data:name==='user_can' ? true : {actor_id:user,site_id:site,location_restricted:false,blocked_screens:[]}}),
  });
  jest.mocked(start).mockResolvedValue({ runId: 'fixture-run', status: Promise.resolve('completed'), returnValue: Promise.resolve({}) } as never);
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

it('pins Sol Medium for a new Ask with no selection', async () => {
  await (await post(base)).text();
  expect((start as jest.Mock).mock.calls[0][1][13].reasoningEffort).toBe('medium');
});

it('pins the first choice, includes it in the digest and respects an omitted preference on replay', async () => {
  expect((await post({...base,reasoning_effort:'invalid'})).status).toBe(400);
  expect(start).not.toHaveBeenCalled();
  const first={...base,instance_id:undefined,reasoning_effort:'astra-max'};
  const response=await post(first);
  expect(response.headers.get('X-Ask-Effort-Supported')).toBe('true');
  await response.text();
  const args=(start as jest.Mock).mock.calls[0][1];
  expect(args[13].reasoningEffort).toBe('astra-max');
  expect(db.query(`SELECT reasoning_effort FROM remote_instances WHERE id='${args[0]}'`)).toBe('astra-max');
  expect((await post({...first,reasoning_effort:'max'})).status).toBe(409);
  const followup={...base,instance_id:args[0],request_id:'another'};
  await (await post(followup)).text();
  expect((start as jest.Mock).mock.calls[1][1][13].reasoningEffort).toBe('astra-max');
  db.query(`UPDATE remote_instances SET reasoning_effort='low'`);
  expect((await post(followup)).status).toBe(202);
  expect(start).toHaveBeenCalledTimes(2);
});

it('guards shared preferences and keeps the queued snapshot immutable',()=>{
  const asActor=(actor:string,allowed:string,query:string)=>db.query(`SET ROLE authenticated; SET ask.actor='${actor}'; SET ask.allowed='${allowed}'; ${query}`);
  const save=`UPDATE remote_instances SET reasoning_effort='medium' WHERE id='${instance}'`;
  expect(()=>asActor(randomUUID(),'yes',save)).toThrow();
  expect(()=>asActor(user,'no',save)).toThrow();
  asActor(user,'yes',save);
  expect(db.query('SELECT reasoning_effort FROM remote_instances')).toBe('medium');
  asActor(user,'yes',`INSERT INTO instance_pending_work(site_id,instance_id,user_id,activity,reasoning_effort) VALUES('${site}','${instance}','${user}','ask','low')`);
  expect(()=>asActor(user,'yes',`UPDATE instance_pending_work SET reasoning_effort='high'`)).toThrow();
  db.query('TRUNCATE instance_pending_work');
});

it.each([false, true])('arbitrates concurrent identical submissions, including session creation: %s', async firstSend => {
  const address = firstSend ? undefined : instance;
  const body = { ...base, instance_id: address, tool_overrides: { a: 1, b: 2 } };
  const responses = await Promise.all(Array.from({ length: 5 }, () => post(body)));
  expect(responses.map(r => r.status).sort()).toEqual([200, 202, 202, 202, 202]);
  const accepted = await responses.find(r => r.status === 200)!.text();
  const replay = await responses.find(r => r.status === 202)!.json();
  expect(replay).toMatchObject({ replayed: true, action_status: 'running', code: 'ASSISTANT_REQUEST_RECORDED' });
  expect(accepted).toContain(`"user_log_id":"${replay.user_log_id}"`);
  expect(count('remote_instances')).toBe(firstSend ? 2 : 1);
  expect(count('instance_logs')).toBe(1);
  // A consumed retry after other turns never revives this action or silently
  // creates another session. Spoofed body attribution is ignored.
  await post({ ...body, instance_id: replay.instance_id, request_id: 'new-intent' });
  db.query(`UPDATE instance_logs SET details=jsonb_set(details,'{status}','"completed"') WHERE id='${replay.user_log_id}'`);
  const again = await post({ ...body, user_id: randomUUID(), instance_id: replay.instance_id, tool_overrides: { b: 2, a: 1 } });
  expect(again.status).toBe(202);
  expect(await again.json()).toMatchObject({ ...replay, action_status: 'completed' });
  expect(count('instance_logs')).toBe(2);
  expect(start).toHaveBeenCalledTimes(2);
  expect((start as jest.Mock).mock.calls[0][1][13].userMessageLogId).toBe(replay.user_log_id);
});

it.each(['paused', 'wrong actor', 'wrong request', 'untrusted'])('reconciles a failed first-send run and only its original checkpoint: %s', async state => {
  let fail!: (status: string) => void;
  jest.mocked(start).mockResolvedValue({ runId: 'fixture-run', status: new Promise(resolve => { fail = resolve; }) } as never);
  const body = { ...base, instance_id: undefined, user_id: randomUUID() };
  const response = await post(body);
  const [created, , , authenticated, , , , , , , , , , options] = (start as jest.Mock).mock.calls[0][1];
  expect(authenticated).toBe(user);
  const id = options.userMessageLogId;
  db.query(`UPDATE instance_logs SET details=details || '{"status":"paused","recovery_pause_reason":"execution_interrupted"}'::jsonb WHERE id='${id}'`);
  if (state === 'wrong actor') db.query(`UPDATE instance_logs SET user_id='${body.user_id}'`);
  if (state === 'wrong request') db.query(`UPDATE instance_logs SET details=jsonb_set(details,'{request_id}','"another-request"')`);
  if (state === 'untrusted') db.query('UPDATE instance_logs SET trusted_user_action=false');
  fail('failed');
  const text = await response.text();
  expect(text).toContain(`event: ${state === 'paused' ? 'paused' : 'unconfirmed'}`);
  expect(text).not.toMatch(/event: (error|completed)|assistant_response|retry/i);
  if (state === 'paused') {
    expect(text).toContain('ASSISTANT_INTERRUPTED_PAUSED');
    const replay = await post(body);
    expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual({ code: 'ASSISTANT_REQUEST_RECORDED', replayed: true,
      instance_id: created, user_log_id: id, action_status: 'paused' });
  }
  expect(start).toHaveBeenCalledTimes(1);
  expect(count('instance_logs')).toBe(1);
});

it.each([false, true])('only one concurrently conflicting body can start, first send: %s', async firstSend => {
  const body = { ...base, instance_id: firstSend ? undefined : instance };
  const results = await Promise.all([post(body), post({ ...body, context: 'different context' })]);
  expect(results.map(r => r.status).sort()).toEqual([200,409]);
  expect(await results.find(r => r.status === 409)!.json()).toMatchObject({ error: { code: 'ASSISTANT_REQUEST_CONFLICT' } });
  expect(count('instance_logs')).toBe(1); expect(start).toHaveBeenCalledTimes(1);
});

it('binds all meaningful execution fields, including ordinary vs linked connector requests', async () => {
  expect((await post(base)).status).toBe(200);
  // Exercise idempotency *after* scoped node admission, not a nonexistent resource.
  const nodeId = randomUUID();
  db.query(`INSERT INTO instance_nodes(id,site_id,instance_id,type) VALUES ('${nodeId}','${site}','${instance}','prompt')`);
  for (const change of [{ message: 'Changed' }, { instance_node_id: nodeId }, { execution_mode: 'harness' },
    { tools: ['x'] }, { use_sdk_tools: true }, { expected_results_amount: 2 }, { system_prompt: 'plan' },
    { skill_mode: 'required', skill_slugs: ['other-skill'] }, { connector_id_hint: connector }]) {
    const result = await post({ ...base, ...change }, 'connector_id_hint' in change);
    expect(result.status).toBe(409);
  }
  expect(start).toHaveBeenCalledTimes(1);
});

it.each(['insert', 'start'])('does not redispatch or mark execution failed after a lost %s acknowledgement', async step => {
  if (step === 'insert') db.loseNextActionAck();
  else jest.mocked(start).mockRejectedValueOnce(new Error('Synthetic lost acknowledgement'));
  expect((await post(base)).status).toBe(503);
  expect((await post(base)).status).toBe(202);
  expect(count('instance_logs')).toBe(1);
  expect(start).toHaveBeenCalledTimes(step === 'insert' ? 0 : 1);
});

it('requires a request ID for all interactive direct-capable turns; unkeyed service calls remain non-direct', async () => {
  for (const extra of [{}, { instance_id: undefined }, { connector_id_hint: connector }]) {
    expect((await post({ ...base, ...extra, request_id: undefined }, 'connector_id_hint' in extra)).status).toBe(400);
  }
  expect(start).not.toHaveBeenCalled(); expect(count('instance_logs')).toBe(0); expect(count('remote_instances')).toBe(1);
  jest.mocked(resolveToolRequestPrincipal).mockResolvedValue({ internal: true, userId: null, siteId: null });
  expect((await post({ ...base, request_id: undefined })).status).toBe(200);
  expect((start as jest.Mock).mock.lastCall![1][13]).not.toHaveProperty('catalogUserSession');
  expect(db.query("SELECT details ? 'ask_request_sha256' FROM instance_logs")).toBe('f');
});

it('marks only interactive direct submissions for the new connector contract', async () => {
  expect((await post({ ...base, execution_mode: 'direct' })).status).toBe(200);
  expect((await post({ ...base, request_id: 'harness', execution_mode: 'harness', ask_connection_policy: true })).status).toBe(200);
  expect(db.query("SELECT details->>'ask_connection_policy' FROM instance_logs WHERE details->>'request_id'='request-1'")).toBe('true');
  expect(db.query("SELECT details->>'ask_connection_policy' FROM instance_logs WHERE details->>'request_id'='harness'")).toBe('false');
});

it('only reads a replay after the current row check, including a first-send parent collision', async () => {
  const body = { ...base, instance_id: undefined };
  expect((await post(body)).status).toBe(200);
  jest.mocked(assistantInstanceAccess).mockResolvedValue(404);
  const result = await post(body);
  expect(result.status).toBe(404); expect(await result.text()).not.toContain('user_log_id');
  expect(start).toHaveBeenCalledTimes(1);
  expect(count('instance_logs')).toBe(1);
});

it('same opaque request ID is scoped to the verified actor, site and destination', async () => {
  expect((await post(base)).status).toBe(200);
  const other = randomUUID(), otherSite = randomUUID(), second = randomUUID(), otherInst = randomUUID();
  jest.mocked(resolveToolRequestPrincipal).mockResolvedValue({ internal: false, userSession: true, userId: other, siteId: null });
  expect((await post(base)).status).toBe(200);
  db.query(`INSERT INTO sites VALUES ('${otherSite}','${other}'); INSERT INTO remote_instances(id,site_id,user_id) VALUES
    ('${second}','${site}','${other}'), ('${otherInst}','${otherSite}','${other}');`);
  expect((await post({ ...base, instance_id: second })).status).toBe(200);
  expect((await post({ ...base, instance_id: otherInst, site_id: otherSite })).status).toBe(200);
  expect(new Set((start as jest.Mock).mock.calls.map(c => c[1][13].userMessageLogId)).size).toBe(4);
  expect(firstAskInstanceId(site,user,false,base.request_id)).not.toBe(firstAskInstanceId(otherSite,user,false,base.request_id));
});

it('a 23505 without a scoped action (including an erased winner) cannot authorize another start', async () => {
  expect((await post(base)).status).toBe(200);
  // An opaque uniqueness reservation models the delete-safe receipt-candidate
  // trigger's SQLSTATE. This suite tests the HTTP reaction, not that migration.
  db.query(`CREATE TABLE fixture_reservations(action_id uuid PRIMARY KEY);
    INSERT INTO fixture_reservations SELECT id FROM instance_logs; DELETE FROM instance_logs;
    CREATE FUNCTION fixture_reserve() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      INSERT INTO fixture_reservations VALUES (NEW.id); RETURN NULL; END $$;
    CREATE TRIGGER reserve AFTER INSERT ON instance_logs FOR EACH ROW EXECUTE FUNCTION fixture_reserve();`);
  try {
    const response = await post(base);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: 'ASSISTANT_ADMISSION_UNCONFIRMED' } });
    expect(count('instance_logs')).toBe(0); expect(start).toHaveBeenCalledTimes(1);
  } finally {
    db.query('DROP TRIGGER reserve ON instance_logs; DROP FUNCTION fixture_reserve(); DROP TABLE fixture_reservations;');
  }
});

it('an interrupted first-session creation cannot be adopted and started by a retry', async () => {
  const id = firstAskInstanceId(site, user, false, base.request_id);
  db.query(`INSERT INTO remote_instances(id,site_id,user_id) VALUES ('${id}','${site}','${user}')`);
  const response = await post({ ...base, instance_id: undefined });
  expect(response.status).toBe(503);
  expect(count('instance_logs')).toBe(0); expect(start).not.toHaveBeenCalled();
});


it('rejects too many explicit Record sources without recording or starting an incomplete turn', async () => {
  const message = Array.from({length:9}, () => `/records/${randomUUID()}`).join(' ');
  const response = await post({...base,message});
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({execution_started:false,error:{code:'ASK_RECORD_LINK_LIMIT'}});
  expect(count('instance_logs')).toBe(0);
  expect(start).not.toHaveBeenCalled();
});

it('binds only explicit native Record references to the trusted submission', async () => {
  const ids = [randomUUID(), randomUUID()], forged = randomUUID();
  const message = `Compare /records/${ids[0]} and https://app.makinari.com/records/${ids[1]}`;
  expect((await post({...base,message,ask_linked_record_ids:[forged]})).status).toBe(200);
  expect(JSON.parse(db.query("SELECT details->'ask_linked_record_ids' FROM instance_logs"))).toEqual(ids);
});

it('admits visible shared instances with the requesting member, never the owner as actor', async () => {
  db.query(`UPDATE remote_instances SET user_id='${randomUUID()}' WHERE id='${instance}'`);
  const record=randomUUID();
  const response = await post({...base,message:`Analyze /records/${record}`});
  expect(response.status).toBe(200);
  expect(db.query('SELECT user_id FROM instance_logs')).toBe(user);
  expect(JSON.parse(db.query("SELECT details->'ask_linked_record_ids' FROM instance_logs"))).toEqual([record]);
  expect(start).toHaveBeenCalledTimes(1);
});

it('cannot use a Record link to enter an invisible shared instance', async () => {
  db.query(`UPDATE remote_instances SET user_id='${randomUUID()}' WHERE id='${instance}'`);
  jest.mocked(assistantInstanceAccess).mockResolvedValueOnce(404);
  expect((await post({...base,message:`Analyze /records/${randomUUID()}`})).status).toBe(404);
  expect(count('instance_logs')).toBe(0);
  expect(start).not.toHaveBeenCalled();
});


it.each([true,false])('cannot insert or dispatch a generic Canvas node action even with no screen hint (keyed: %s)',async keyed=>{
  jest.mocked(resolveToolRequestPrincipal).mockResolvedValue({internal:true,userId:null,siteId:null});
  const node=randomUUID();db.query(`INSERT INTO instance_nodes VALUES ('${node}','${site}','${instance}','generate-canvas')`);
  const body={...base,instance_node_id:node,request_id:keyed?randomUUID():undefined,context:JSON.stringify({nodeType:'prompt'})};
  const denied=await post(body);expect(denied.status).toBe(409);expect((await denied.json()).execution_started).toBe(false);
  expect(count('instance_logs')).toBe(0);expect(start).not.toHaveBeenCalled();
  db.query(`UPDATE instance_nodes SET type='generate-image' WHERE id='${node}'`);
  expect((await post(body)).status).toBe(200);expect(count('instance_logs')).toBe(1);
  expect(db.query('SELECT generic_node_checked FROM instance_logs')).toBe('t');expect(start).toHaveBeenCalledTimes(1);
});
