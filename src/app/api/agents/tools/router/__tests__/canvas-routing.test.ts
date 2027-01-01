import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { listInput, readInput, writeInput } from '@/lib/canvas/assistant/contract';
import { collectionWriterSchema } from '@/lib/canvas/assistant/collection';
import { speechInput } from '@/lib/canvas/assistant/caption-edit';
import { titleInput } from '@/lib/canvas/assistant/native-sources';
import { mediaInput } from '@/lib/canvas/assistant/media-reader';
import { previewInput, storyboardInput, compositionInput } from '@/lib/canvas/assistant/preview';
import { componentInput } from '@/lib/canvas/assistant/components';
import { brandInput,prepareInput } from '@/lib/canvas/assistant/brand-kit';
import { EmbeddingsService } from '@/lib/services/embeddings-service';
import { publicInputSchema } from '@/lib/tools/public-input-schema';
import { relevantScreensForTool } from '@/lib/tools/screen-relevance';
import { routeTools, withToolsRouter, TOOL_CATEGORIES } from '../assistantProtocol';
import { guardFinalToolCatalog, loadToolScreenAccess } from '../screen-access';
import { canvasResource } from '@/lib/canvas/assistant/resource';
import { BoundToolSet, bindRequestTools } from '../tool-routing-policy';

jest.mock('@/lib/services/embeddings-service', () => ({ EmbeddingsService: { generateEmbeddings: jest.fn() } }));
jest.mock('../screen-access', () => ({ ...jest.requireActual('../screen-access'), loadToolScreenAccess: jest.fn() }));

const scope = { siteId: randomUUID(), userId: randomUUID() };
const canvas_id = randomUUID();
const layer_id = 'clip';
const version = 7;
const patch = writeInput.options[1];
const captions = patch.extend({ action: z.literal('apply_captions'), changes: patch.shape.changes.optional() });
const changes = [{ old_text: 'data-enter="fade"', new_text: 'data-enter="slide-up" data-enter-ms="370"' }];
const edit = { action: 'apply_captions', canvas_id, expected_version: version, changes };
const schemas = {
  list_canvases: listInput,
  resolve_canvas_by_title: titleInput,
  read_screen_context: z.object({}).strict(),
  read_canvas: readInput,
  preview_canvas: previewInput,
  preview_canvas_storyboard: storyboardInput,
  inspect_canvas_composition: compositionInput,
  get_brand_kit: brandInput,
  prepare_canvas_asset:prepareInput,
  canvas_component_library: componentInput,
  read_canvas_media_references: mediaInput,
  transcribe_canvas_video: speechInput,
  write_on_canvas: captions,
};
const names = Object.keys(schemas);
const denied = { success: false, code: 'TOOL_SCREEN_ACCESS_DENIED', executed: false };
function definition(name: string, schema: z.ZodTypeAny = z.object({}).strict()) {
  return { name, description: `Private ${name}`, parameters: publicInputSchema(schema),
    execute: jest.fn(async (_input: unknown) => ({ ok: true, output: { operation: name } })) };
}
function setup(screen: 'canvases' | 'assets' | 'contentCreator' = 'canvases') {
  const operations = Object.entries(schemas).map(([name, schema]) => definition(name, schema));
  const definitions = [...operations, definition('canvas'), definition('webSearch'), definition('sales')];
  const allowed = new Set(definitions.map(t => t.name));
  const authorize = jest.fn(async () => allowed);
  const host = { ...scope, screenHost: { screen, authorize } };
  const [router] = routeTools(definitions, host);
  return { router, host, allowed, authorize, operations, definitions };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(loadToolScreenAccess).mockResolvedValue({ isAdmin: true, isSiteOwner: true, blockedScreens: [] });
});

it('A6: one live router rechecks only the delegated target and never accepts a custom replacement', async () => {
  const record = definition('record');
  const delegated = definition('list_canvases');
  const spoof = definition('list_canvases');
  const inspect = jest.fn(async () => [delegated]);
  let restricted = false;
  const action = { ...scope, instanceId: randomUUID(), actionId: randomUUID() };
  const grant = bindRequestTools(action, { ...action, adapter:canvasResource, inspect, restricted: () => restricted });
  const [router] = routeTools([record, spoof, ...grant], scope);
  const read = (name:string) => router.execute({action:'call',name,args:'{}'});
  expect((await router.execute({action:'list'})).tools.map((t:any)=>t.name)).toEqual(['list_canvases','record']);
  for (const name of ['record','list_canvases','record']) expect(await read(name)).toMatchObject({success:true,name});
  expect(inspect).toHaveBeenCalledTimes(2);
  restricted = true;
  const query = randomUUID();
  expect(await router.execute({action:'search',query})).toMatchObject({tools:[]});
  expect(EmbeddingsService.generateEmbeddings).not.toHaveBeenCalled();
  restricted = false;
  inspect.mockRejectedValue(new Error('private detail'));
  expect(await read(delegated.name)).toMatchObject(denied);
  expect(await read('record')).toMatchObject({success:true});
  expect((await router.execute({action:'list'})).tools.map((t:any)=>t.name)).toEqual(['record']);
  for (const wrong of [{siteId:randomUUID()},{userId:randomUUID()}]) {
    inspect.mockClear();
    const [other] = routeTools([record, spoof, ...grant], {...scope,...wrong});
    expect(await other.execute({action:'call',name:delegated.name})).toMatchObject(denied);
    expect(inspect).not.toHaveBeenCalled();
  }
  expect(record.execute).toHaveBeenCalledTimes(3);
  expect(delegated.execute).toHaveBeenCalledTimes(1);
  expect(spoof.execute).not.toHaveBeenCalled();
});

it('uses ordinary permissions before discovery and execution, including revocation between describe and call', async () => {
  const action = { ...scope, instanceId: randomUUID(), actionId: randomUUID() };
  const write = definition('write_on_canvas');
  const sales = definition('sales');
  const inspect = jest.fn(async () => [write, definition('sales'), definition('verify_canvas_revision')]);
  const request = { ...action, adapter:canvasResource, inspect, restricted: () => false };
  const [router] = routeTools([sales, ...bindRequestTools(action, request)], scope);
  const name = write.name;
  expect(await router.execute({ action: 'describe', name })).toMatchObject({ success: true, name });
  expect(inspect).toHaveBeenCalledTimes(1);
  jest.mocked(loadToolScreenAccess).mockResolvedValue({ isAdmin: false, blockedScreens: ['robots'] });
  for (const action of ['list', 'search']) {
    expect((await router.execute({ action, query: name })).tools.map((t: any) => t.name)).not.toContain(name);
  }
  for (const action of ['describe', 'call']) expect(await router.execute({ action, name, args: '{}' })).toMatchObject(denied);
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(write.execute).not.toHaveBeenCalled();
  expect(await router.execute({ action: 'call', name: sales.name, args: '{}' })).toMatchObject({ success: true });
  expect(sales.execute).toHaveBeenCalledTimes(1);
  jest.mocked(loadToolScreenAccess).mockResolvedValue({ isAdmin: false, blockedScreens: [] });
  const listed = await router.execute({ action: 'list', screen: 'robots' });
  expect(listed.tools.map((t: any) => t.name)).toContain(name);
  expect(listed.tools.map((t: any) => t.name)).not.toContain('verify_canvas_revision');
  expect(await router.execute({ action: 'call', name, args: '{}' })).toMatchObject({ success: true, name });
  expect(write.execute).toHaveBeenCalledTimes(1);
});

it('distinguishes absent live operations from revoked permissions without exposing schemas',async()=>{
  const action={...scope,instanceId:randomUUID(),actionId:randomUUID()};
  const inspect=jest.fn(async()=>[definition('read_canvas')]);
  const request={...action,adapter:canvasResource,inspect,restricted:()=>false};
  const [router]=routeTools(bindRequestTools(action,request),scope);
  for(const action of ['describe','call']){
    const output=await router.execute({action,name:'read_canvas_media_references',args:'{}'});
    expect(output).toMatchObject({success:false,executed:false,effectStarted:false,code:'TOOL_NOT_IN_CURRENT_CONTEXT'});
    expect(output).not.toHaveProperty('parameters');
  }
  jest.mocked(loadToolScreenAccess).mockResolvedValue({isAdmin:false,blockedScreens:['assets']});
  expect(await router.execute({action:'describe',name:'read_canvas_media_references'})).toMatchObject(denied);
  expect(inspect).toHaveBeenCalledTimes(2);
});

it('never converts JSON, custom definitions or another action into host authority', async () => {
  const action = { ...scope, instanceId: randomUUID(), actionId: randomUUID() };
  const tool = definition('read_canvas');
  const inspect = jest.fn(async () => [tool]);
  const request = { ...action, adapter:canvasResource, inspect, restricted: () => false };
  for (const field of ['instanceId', 'actionId', 'userId', 'siteId']) {
    expect(bindRequestTools(action, { ...request, [field]: randomUUID() })).toEqual([]);
  }
  const [set] = bindRequestTools(action, request);
  const spoof = { ...JSON.parse(JSON.stringify(set)), ...tool, inspect };
  const [router] = routeTools([spoof, definition('verify_canvas_revision')], scope);
  expect(await router.execute({ action: 'list' })).toMatchObject({ tools: [] });
  for (const name of ['read_canvas', 'verify_canvas_revision']) {
    expect(await router.execute({ action: 'call', name, args: '{}' })).toMatchObject(denied);
  }
  expect(inspect).not.toHaveBeenCalled();
  expect(tool.execute).not.toHaveBeenCalled();
});

it('never routes a write under a read-only binding and keeps receipts on the ordinary path', async () => {
  const name = 'verify_canvas_revision';
  const write = { ...definition(name), effect: 'write' as const };
  const [router] = routeTools([new BoundToolSet('canvasRevision', scope, async () => [write])], scope);
  expect(router.requestLocal).toBeUndefined();
  expect(await router.execute({ action: 'call', name, args: '{}' })).toMatchObject(denied);
  expect(write.execute).not.toHaveBeenCalled();
});

it('discovers and calls each concrete operation with its exact arguments and private result, never a proxy', async () => {
  const { router, authorize, operations, definitions } = setup();
  const inputs = [{ query: 'Launch' }, { title: 'Launch v 13' }, {}, { canvas_id, version, offset: 8000 },
    { canvas_id, version, second: 2.5 },
    { canvas_id, version, seconds:[0,2.5] }, { canvas_id, version }, {query:'logo'},
    {operation:'prepare_batch',groups:['brand_identity','product_modules'],resources:['module:leads']}, {recipe:'connection'},
    { canvas_id, version, layer_id }, { mode: 'classic', layer_id }, edit];
  expect(router.name).toBe('tools');
  expect(router.parameters.properties).not.toHaveProperty('screen');
  expect((await router.execute({ action: 'list' })).tools.map((t: any) => t.name)).toEqual(names);
  for (const [i, tool] of operations.entries()) {
    const { name, parameters } = tool;
    const category = name === 'read_screen_context' ? 'ui' : 'content';
    const found = await router.execute({ action: 'search', query: name, category });
    expect(found.tools).toContainEqual({ name, category, description: tool.description });
    expect(await router.execute({ action: 'describe', name })).toMatchObject({ success: true, name, category, parameters });
    expect(tool.execute).not.toHaveBeenCalled();
    expect(await router.execute({ action: 'call', name, args: JSON.stringify(inputs[i]) })).toEqual({
      success: true, name, result: { ok: true, output: { operation: name } },
    });
    expect(tool.execute.mock.calls).toEqual([[inputs[i]]]);
    expect(relevantScreensForTool(name)).toContain('canvases');
  }
  expect(authorize).toHaveBeenCalledTimes(1 + 3 * names.length);
  expect(loadToolScreenAccess).not.toHaveBeenCalled();
  expect(EmbeddingsService.generateEmbeddings).not.toHaveBeenCalled();
  for (const tool of definitions.slice(operations.length)) expect(tool.execute).not.toHaveBeenCalled();
});

it('requires fresh live permission even for known names and fails closed on lost delegation', async () => {
  const { router, authorize, allowed, operations } = setup();
  for (const { name, execute } of operations) {
    expect(await router.execute({ action: 'describe', name })).toMatchObject({ success: true });
    allowed.delete(name);
    for (const action of ['describe', 'call']) {
      const result = await router.execute({ action, name, args: '{}' });
      expect(result).toMatchObject(denied);
      expect(result).not.toHaveProperty('parameters');
    }
    expect(execute).not.toHaveBeenCalled();
  }
  for (const action of ['list', 'search']) expect(await router.execute({ action, query: 'canvas' })).toMatchObject({ tools: [] });
  authorize.mockRejectedValue(new Error('private lookup details'));
  const result = await router.execute({ action: 'list' });
  expect(result).toMatchObject(denied);
  expect(JSON.stringify(result)).not.toContain('private lookup details');
  expect(loadToolScreenAccess).not.toHaveBeenCalled();
});

it('keeps reserved names and the retired gateway out of ordinary discovery and custom direct tools', async () => {
  const { operations } = setup();
  const injected = [...operations, definition('canvas')];
  const [router] = routeTools(injected, scope);
  expect(await router.execute({ action: 'list' })).toMatchObject({ tools: [] });
  expect(TOOL_CATEGORIES).not.toHaveProperty('canvas');
  expect(relevantScreensForTool('canvas')).toEqual([]);
  const custom = withToolsRouter(operations, new Set(names), scope);
  expect(custom.map(t => t.name)).toEqual(['tools']);
  for (const tool of injected) {
    for (const action of ['describe', 'call']) {
      expect(await router.execute({ action, name: tool.name, screen: 'canvases', args: '{}' })).toMatchObject(denied);
    }
    await expect(guardFinalToolCatalog([tool], scope)[0].execute({})).rejects.toMatchObject({ status: 403 });
    expect(tool.execute).not.toHaveBeenCalled();
  }
});

it('enforces host boundaries even when given extra definitions and an overinclusive name set', async () => {
  const assets = setup('assets');
  expect((await assets.router.execute({ action: 'list' })).tools).toEqual([expect.objectContaining({ name: 'read_screen_context' })]);
  expect(await assets.router.execute({ action: 'call', name: 'read_screen_context', args: '{}' })).toMatchObject({ success: true });
  const card = setup('contentCreator');
  for (const name of ['list_canvases', 'resolve_canvas_by_title']) {
    expect(await card.router.execute({ action: 'describe', name })).toMatchObject({ success: false });
  }
  const [missingActor] = routeTools(card.definitions, { ...card.host, userId: undefined });
  expect(await missingActor.execute({ action: 'list' })).toMatchObject(denied);
  expect(loadToolScreenAccess).not.toHaveBeenCalled();
});

it('rejects principal overrides on every operation and invalid typed inputs before dispatch', async () => {
  const { router, operations } = setup();
  for (const { name } of operations) {
    for (const args of [{ site_id: randomUUID() }, { userId: randomUUID() }]) {
      expect(await router.execute({ action: 'call', name, args })).toMatchObject(denied);
    }
  }
  for (const [name, args] of [
    ['read_screen_context', { thought_process: 'unexpected' }],
    ['resolve_canvas_by_title', {}], ['resolve_canvas_by_title', { title: ['Launch'] }],
    ['transcribe_canvas_video', { operation: 'new', mode: 'invent' }], ['transcribe_canvas_video', { operation: 'new', mode: 'bold', prompt: 'edit' }],
    ['transcribe_canvas_video', { call_id: randomUUID(), mode: 'classic' }], ['transcribe_canvas_video', { operation: 'force', mode: 'classic' }],
    ['write_on_canvas', { ...edit, action: 'replace' }], ['write_on_canvas', { ...edit, changes: JSON.stringify(changes) }],
    ['write_on_canvas', { ...edit, changes: [{ new_text: 'missing original' }] }],
  ]) {
    expect(await router.execute({ action: 'call', name, args })).toMatchObject({
      success: false, code: 'INVALID_TOOL_ARGUMENTS', executed: false, effectStarted: false,
    });
  }
  for (const tool of operations) expect(tool.execute).not.toHaveBeenCalled();
});

it('only describes and accepts the writer variant supplied at this step, including optional caption changes', async () => {
  const { host, router } = setup();
  const name = 'write_on_canvas';
  const collection = definition(name, collectionWriterSchema({ insert: true, update: false }));
  const [before] = routeTools([collection], host);
  const schema = (await before.execute({ action: 'describe', name })).parameters;
  expect(JSON.stringify(schema)).toContain('clone_version');
  expect(JSON.stringify(schema)).not.toContain('apply_captions');
  expect(await before.execute({ action: 'call', name, args: edit })).toMatchObject({ executed: false });
  expect(collection.execute).not.toHaveBeenCalled();
  expect(await before.execute({ action: 'call', name, args: { action: 'clone_version', canvas_id, version, title: 'Copy' } }))
    .toMatchObject({ success: true });
  const after = (await router.execute({ action: 'describe', name })).parameters;
  expect(after.properties.action.const).toBe('apply_captions');
  expect(after.required).not.toContain('changes');
  expect(await router.execute({ action: 'call', name, args: { action: 'apply_captions', canvas_id, expected_version: version } }))
    .toMatchObject({ success: true });
});
