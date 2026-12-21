import { randomBytes } from 'node:crypto';
import { InstanceContextManager } from '../InstanceContextManager';
import { estimateTokens, measureInstanceContext } from '../instance-context-budget';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { AIAgentExecutor } from '@/lib/custom-automation/ai-agent-executor';
import { EmbeddingsService } from '@/lib/services/embeddings-service';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn(), rpc: jest.fn() } }));
jest.mock('@/lib/custom-automation/ai-agent-executor', () => ({
  AIAgentExecutor: jest.fn().mockImplementation(() => ({ act: jest.fn().mockResolvedValue({ text: 'Preserve the error and completed tool call.' }) })),
}));
jest.mock('@/lib/services/embeddings-service', () => ({
  EmbeddingsService: { generateEmbeddings: jest.fn().mockResolvedValue({ embeddings: [Array(1536).fill(0.1)] }) },
}));

const admin = supabaseAdmin as jest.Mocked<typeof supabaseAdmin>;
const timestamp = (index: number) => new Date(Date.UTC(2026, 8, 25, 12, 0, index)).toISOString();
const logs = Array.from({ length: 40 }, (_, index) => ({
  id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
  created_at: timestamp(index),
  log_type: index === 10 ? 'error' : index === 11 ? 'tool_call' : 'agent_action',
  tool_name: index === 11 ? 'browser' : null,
  level: index === 10 ? 'error' : 'info',
  message: `Log ${index} ${'long context '.repeat(42)}`,
  tool_result: null,
  details: {},
}));

function chain(result: unknown) {
  const query: any = {};
  for (const method of ['select', 'eq', 'in', 'order', 'or']) query[method] = jest.fn().mockReturnValue(query);
  query.limit = jest.fn().mockReturnValue(query);
  query.maybeSingle = jest.fn().mockResolvedValue(result);
  query.then = (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve);
  return query;
}

function mockPagedLogs(
  history: typeof logs,
  readState: () => { cursor_at: string; cursor_log_id: string } | null = () => null,
  readMemory: () => { id: string; summary: string; end_at: string; end_log_id: string } | null = () => null,
) {
  (admin.from as jest.Mock).mockImplementation((table: string) => {
    if (table === 'instance_context_state') return chain({ data: readState(), error: null });
    if (table === 'instance_context_memories') {
      const memory = readMemory();
      return chain({ data: memory ? [memory] : [], error: null });
    }
    if (table !== 'instance_logs') throw new Error(`Unexpected table: ${table}`);
    const filters: string[] = [];
    const equalityFilters: Record<string, unknown> = {};
    let ascending = false;
    let limit = 200;
    let offset = 0;
    const query: any = {};
    query.select = query.in = jest.fn().mockReturnValue(query);
    query.eq = jest.fn((column: string, value: unknown) => { equalityFilters[column] = value; return query; });
    query.range = jest.fn((from: number, to: number) => { offset = from; limit = to - from + 1; return query; });
    query.or = jest.fn((filter: string) => { filters.push(filter); return query; });
    query.order = jest.fn((column: string, options: { ascending: boolean }) => {
      if (column === 'created_at') ascending = options.ascending;
      return query;
    });
    query.limit = jest.fn((size: number) => { limit = size; return query; });
    query.then = (resolve: (result: unknown) => unknown) => {
      const rows = history.filter(log => (!equalityFilters.log_type || log.log_type === equalityFilters.log_type) && filters.every(filter => {
        const match = filter.match(/created_at\.(gt|lt)\.([^,]+),and\(created_at\.eq\.[^,]+,id\.(?:gt|lt)\.([^)]+)\)/);
        if (!match) throw new Error(`Unexpected keyset: ${filter}`);
        const key = `${log.created_at}|${log.id}`;
        const bound = `${match[2]}|${match[3]}`;
        return match[1] === 'gt' ? key > bound : key < bound;
      }));
      rows.sort((a, b) => {
        const first = `${a.created_at}|${a.id}`;
        const second = `${b.created_at}|${b.id}`;
        return ascending ? first.localeCompare(second) : second.localeCompare(first);
      });
      return Promise.resolve({ data: rows.slice(offset, offset + limit), error: null }).then(resolve);
    };
    return query;
  });
}

function historyLogs(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    ...logs[0], id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    created_at: new Date(Date.UTC(2026, 8, 25, 12, 0, index)).toISOString(),
    message: `Decision ${index}`,
  }));
}

describe('InstanceContextManager', () => {
  const oldModel = process.env.INSTANCE_CONTEXT_SUMMARY_MODEL;
  const oldOpenRouter = process.env.OPENROUTER_API_KEY;
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.OPENROUTER_API_KEY = randomBytes(24).toString('hex');
  });
  afterAll(() => {
    if (oldModel === undefined) delete process.env.INSTANCE_CONTEXT_SUMMARY_MODEL;
    else process.env.INSTANCE_CONTEXT_SUMMARY_MODEL = oldModel;
    if (oldOpenRouter === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = oldOpenRouter;
  });

  it('answers a 415-row Ask from the saved memory and evidence without waiting for any inference', async () => {
    const history = historyLogs(415).map(log => ({ ...log, message: `${log.message} ${'x'.repeat(1400)}` }));
    history[0] = { ...history[0], log_type: 'user_action', message: 'Original objective' };
    history[413] = { ...history[413], log_type: 'tool_call', message: 'Last verified receipt' };
    history[414] = { ...history[414], log_type: 'user_action', message: 'Cual es el estado del flujo?' };
    const cursor = { cursor_at: history[4].created_at, cursor_log_id: history[4].id };
    mockPagedLogs(history, () => cursor, () => ({ id: 'saved', summary: 'Saved progress',
      end_at: cursor.cursor_at, end_log_id: cursor.cursor_log_id }));
    const reader = new InstanceContextManager('instance', 'site');
    const text = await reader.buildHistory(history[414].message, 'azure', 'gpt-4o');
    expect(AIAgentExecutor).not.toHaveBeenCalled();
    expect(EmbeddingsService.generateEmbeddings).not.toHaveBeenCalled();
    expect(admin.rpc).not.toHaveBeenCalled();
    for (const term of ['Saved progress', 'Original objective', 'Last verified receipt', history[414].message,
      'PARTIAL INSTANCE HISTORY', 'instance_history']) expect(text).toContain(term);
    expect(estimateTokens(text)).toBeLessThanOrEqual(6000);
    expect(reader.pendingCompaction).toEqual({ cursorLogId: cursor.cursor_log_id });
    expect(await reader.compactHistoryBatch('azure', 'gpt-4o', null)).toBe(false);
    expect(AIAgentExecutor).not.toHaveBeenCalled();
  });

  it('recovers from a failed metadata probe without another probe, inference or cursor write', async () => {
    const history = historyLogs(415);
    const cursor = { cursor_at: history[1].created_at, cursor_log_id: history[1].id };
    mockPagedLogs(history, () => cursor, () => ({ id: 'm', summary: 'Current memory', end_at: cursor.cursor_at, end_log_id: cursor.cursor_log_id }));
    const reader = new InstanceContextManager('instance', 'site');
    const text = await reader.buildHistory('Status?', 'azure', 'gpt-4o', { recovery: true });
    expect(text).toContain('Current memory');
    expect(text).toContain('Decision 414');
    expect(text).toContain('PARTIAL INSTANCE HISTORY');
    expect(reader.pendingCompaction).toBeUndefined();
    expect(admin.from).toHaveBeenCalledTimes(6);
    expect(EmbeddingsService.generateEmbeddings).not.toHaveBeenCalled();
    expect(admin.rpc).not.toHaveBeenCalled();
  });

  it('does not advance the cursor when embeddings fail and retains tactical logs', async () => {
    process.env.INSTANCE_CONTEXT_SUMMARY_MODEL = 'summary-model';
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    (EmbeddingsService.generateEmbeddings as jest.Mock).mockRejectedValueOnce(new Error('embedding unavailable'));
    (admin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'instance_context_state') return chain({ data: null, error: null });
      if (table === 'instance_logs') return chain({ data: [...logs].reverse(), error: null });
      return chain({ data: [], error: null });
    });
    const reader = new InstanceContextManager('instance', 'site');
    const text = await reader.buildHistory('hello', 'azure', 'gpt-4o');
    expect(await reader.compactHistoryBatch('azure', 'gpt-4o', null)).toBe(false);
    expect(EmbeddingsService.generateEmbeddings).toHaveBeenCalledTimes(1);
    expect(text).toContain('tool_call:browser');
    expect(text).toContain('error');
    expect(admin.rpc).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('retains WhatsApp message IDs and quotes alongside image-then-text history', async () => {
    const history = [{ ...logs[0], log_type: 'user_action', message: '[Archivo adjunto - image/png]: https://example.invalid/photo.png',
      details: { message_sid: 'image-message' } },
    { ...logs[1], log_type: 'user_action', message: 'Edit this image', details: { message_sid: 'text-message', quoted_message_sid: 'image-message' } }];
    (admin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'instance_context_state') return chain({ data: null, error: null });
      if (table === 'instance_logs') return chain({ data: [...history].reverse(), error: null });
      return chain({ data: [], error: null });
    });
    const text = await new InstanceContextManager('instance', 'site').buildHistory('Edit this image', 'openrouter', 'openai/gpt-6.1-sol');
    expect(text).toContain('"message_sid":"image-message"');
    expect(text).toContain('"quoted_message_sid":"image-message"');
    expect(text.indexOf('photo.png')).toBeLessThan(text.indexOf('Edit this image'));
  });

  it('preserves entity identity, timestamps and interleaved tool chronology for a follow-up', async () => {
    const history = historyLogs(5);
    history[0] = { ...history[0], log_type: 'user_action', message: 'Busca el contenido, lead y producto de QA' };
    history[1] = { ...history[1], log_type: 'tool_call', tool_name: 'tools', message: 'QA_LOOKUP_RESULT',
      tool_result: { success: true, result: [{ entity: 'content', id: 'content-reference', name: 'QA Content' },
        { entity: 'lead', id: 'lead-reference', name: 'QA Lead' },
        { entity: 'catalog_item', id: 'product-reference', name: 'QA Product' }] } as any };
    history[2] = { ...history[2], message: 'El seleccionado es QA Product',
      details: { catalog_item_id: 'product-reference', instance_node_id: 'linked-node', status: 'completed' } };
    history[3] = { ...history[3], log_type: 'tool_call', message: 'NODE_TOOL_RESULT',
      details: { instance_node_id: 'other-node', execution_mode: 'node' } };
    history[4] = { ...history[4], log_type: 'user_action', message: 'Ahora cambia ese producto' };
    mockPagedLogs(history);
    const text = await new InstanceContextManager('instance', 'site').buildHistory(history[4].message, 'openrouter', 'openai/gpt-6.1-sol');
    for (const log of history) {
      expect(text).toContain(`log_id=${log.id}`);
      expect(text).toContain(`created_at=${log.created_at}`);
    }
    expect(text).toContain('"catalog_item_id":"product-reference"');
    expect(text).toContain('"instance_node_id":"other-node"');
    expect(text).toContain('"execution_mode":"node"');
    expect(text.indexOf('QA_LOOKUP_RESULT')).toBeLessThan(text.indexOf('El seleccionado'));
    expect(text.indexOf('NODE_TOOL_RESULT')).toBeLessThan(text.indexOf('Ahora cambia'));
    for (const id of ['content-reference', 'lead-reference', 'product-reference']) expect(text).toContain(id);
  });

  it('protects the latest assistant referent from noisy audit logs in partial history', async () => {
    delete process.env.OPENROUTER_API_KEY;
    const history = historyLogs(2200);
    history[2] = { ...history[2], log_type: 'user_action', message: 'Busca mis tres elementos de QA' };
    history[3] = { ...history[3], message: 'SELECTED_QA_PRODUCT product-reference',
      details: { catalog_item_id: 'product-reference' } };
    for (let index = 4; index < history.length - 1; index++) {
      history[index] = { ...history[index], log_type: 'tool_call', message: `AUDIT_${index}`, tool_result: {} as any };
    }
    history[history.length - 1] = { ...history.at(-1)!, log_type: 'user_action', message: 'Cambia ese producto' };
    mockPagedLogs(history);
    const text = await new InstanceContextManager('instance', 'site').buildHistory('Cambia ese producto', 'openrouter', 'openai/gpt-6.1-sol');
    expect(text).toContain('PARTIAL INSTANCE HISTORY');
    expect(text).toContain('SELECTED_QA_PRODUCT');
    expect(text).toContain('"catalog_item_id":"product-reference"');
    expect(text).toContain('Cambia ese producto');
    expect(estimateTokens(text)).toBeLessThanOrEqual(6000);
    expect(admin.rpc).not.toHaveBeenCalled();
  });

  it('preserves structured selection identity when assistant prose is too large for the preview', async () => {
    delete process.env.OPENROUTER_API_KEY;
    const history = historyLogs(2200);
    history[2198] = { ...history[2198], message: `SELECTED_PRODUCT ${'Long explanation '.repeat(2000)}`,
      details: { catalog_item_id: 'exact-product-reference', instance_node_id: 'origin-node',
        assistant_recovery: { private: 'DO_NOT_INCLUDE_RAW_RECOVERY' } } };
    history[2199] = { ...history[2199], log_type: 'user_action', message: 'Cambia ese producto' };
    mockPagedLogs(history);
    const text = await new InstanceContextManager('instance', 'site').buildHistory('Cambia ese producto', 'openrouter', 'openai/gpt-6.1-sol');
    expect(text).toContain('PARTIAL INSTANCE HISTORY');
    expect(text).toContain('EXCERPT');
    expect(text).toContain('"catalog_item_id":"exact-product-reference"');
    expect(text).toContain('"instance_node_id":"origin-node"');
    expect(text).not.toContain('DO_NOT_INCLUDE_RAW_RECOVERY');
    expect(estimateTokens(text)).toBeLessThanOrEqual(6000);
    expect(admin.rpc).not.toHaveBeenCalled();
  });

  it('keeps tactical evidence when embeddings are unavailable and skips an unpersistable summary call', async () => {
    delete process.env.INSTANCE_CONTEXT_SUMMARY_MODEL;
    delete process.env.OPENROUTER_API_KEY;
    (admin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'instance_context_state') return chain({ data: null, error: null });
      if (table === 'instance_logs') return chain({ data: [...logs].reverse(), error: null });
      return chain({ data: [], error: null });
    });
    const text = await new InstanceContextManager('instance', 'site').buildHistory('hello', 'azure', 'gpt-4o');
    expect(await new InstanceContextManager('instance', 'site').compactHistoryBatch('azure', 'gpt-4o', null)).toBe(false);
    expect(text).toContain('TACTICAL INSTANCE EVIDENCE');
    expect(text).toContain('Log 10');
    expect(text).toContain('tool_call:browser');
    expect(admin.rpc).not.toHaveBeenCalled();
    expect(AIAgentExecutor).not.toHaveBeenCalled();
  });

  it('persists the model-specific output reserve with the new RPC signature', async () => {
    (admin.rpc as jest.Mock).mockResolvedValue({ data: null, error: null });
    await new InstanceContextManager('instance', 'site').recordUsage({
      provider: 'gemini', model: 'gemini-3.1-pro-preview', usedTokens: 3000,
      availableTokens: 1_048_576, reservedOutputTokens: 0, utilization: 3000 / 1_048_576,
      source: 'estimate', measuredAt: '2026-09-25T12:00:00Z',
    });
    expect(admin.rpc).toHaveBeenCalledWith('record_instance_context_usage', expect.objectContaining({
      p_reserved_output_tokens: 0, p_available_tokens: 1_048_576,
    }));
  });

  it('writes only numeric breakdowns after saving the total, with a matching checkpoint', async () => {
    (admin.rpc as jest.Mock).mockResolvedValue({ data: null, error: null });
    const usage = measureInstanceContext({ provider: 'azure', model: 'deployment',
      system: 'Instructions', messages: [{ role: 'user', content: 'Hi' }], tools: [] });
    await new InstanceContextManager('instance', 'site').recordUsage(usage);
    expect(admin.rpc).toHaveBeenCalledTimes(2);
    expect((admin.rpc as jest.Mock).mock.calls.map(([name]) => name)).toEqual([
      'record_instance_context_usage', 'record_instance_context_breakdown',
    ]);
    const breakdown = (admin.rpc as jest.Mock).mock.calls[1][1];
    expect(breakdown).toEqual(expect.objectContaining({
      p_instance_id: 'instance', p_site_id: 'site', p_measured_at: usage.measuredAt,
      p_breakdown: expect.objectContaining({ usedTokens: usage.usedTokens, measuredAt: usage.measuredAt }),
    }));
    expect(JSON.stringify(breakdown)).not.toContain('Instructions');
  });

  it('keeps legacy totals usable when the breakdown RPC is not deployed', async () => {
    (admin.rpc as jest.Mock).mockResolvedValueOnce({ error: null })
      .mockResolvedValueOnce({ error: { code: 'PGRST202', message: 'function not found' } });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const usage = measureInstanceContext({ provider: 'azure', model: 'deployment', system: '',
        messages: [{ role: 'user', content: 'Hi' }], tools: [] });
      await new InstanceContextManager('instance', 'site').recordUsage(usage);
      expect(warn).not.toHaveBeenCalled();
      expect(admin.rpc).toHaveBeenCalledTimes(2);
    } finally { warn.mockRestore(); }
  });

  it('does not persist a breakdown if the total was not written', async () => {
    (admin.rpc as jest.Mock).mockResolvedValue({ error: { code: '42501', message: 'denied' } });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const usage = measureInstanceContext({ provider: 'azure', model: 'deployment', system: '', messages: [], tools: [] });
      await new InstanceContextManager('instance', 'site').recordUsage(usage);
      expect(admin.rpc).toHaveBeenCalledTimes(1);
    } finally { warn.mockRestore(); }
  });

  it('saves usage through the oldest RPC when the deployed table has no output_tokens column', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    (admin.rpc as jest.Mock).mockResolvedValueOnce({ error: {
      code: '42703', message: 'column instance_context_state.output_tokens does not exist',
    } }).mockResolvedValueOnce({ error: { code: 'PGRST202', message: 'nine-argument function missing' } })
      .mockResolvedValueOnce({ error: null });
    try {
      await new InstanceContextManager('instance', 'site').recordUsage({
        provider: 'azure', model: 'custom', usedTokens: 700,
        availableTokens: null, reservedOutputTokens: 0, utilization: null,
        source: 'estimate', measuredAt: '2026-09-25T12:00:00Z',
      });
      expect(admin.rpc).toHaveBeenCalledTimes(3);
      expect((admin.rpc as jest.Mock).mock.calls[0][1]).toHaveProperty('p_reserved_output_tokens', 0);
      expect((admin.rpc as jest.Mock).mock.calls[1][1]).toHaveProperty('p_output_tokens', null);
      expect((admin.rpc as jest.Mock).mock.calls[2][1]).not.toHaveProperty('p_output_tokens');
      expect(warn).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); }
  });

  it('does not turn unreported output into zero on a legacy NOT NULL table', async () => {
    (admin.rpc as jest.Mock).mockResolvedValue({ error: { code: '23502', message: 'output_tokens is required' } });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await new InstanceContextManager('instance', 'site').recordUsage({
        provider: 'azure', model: 'deployment', usedTokens: 700,
        outputTokens: null, availableTokens: null, reservedOutputTokens: 0, utilization: null,
        source: 'estimate', measuredAt: timestamp(0),
      });
      expect(admin.rpc).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('nullable output_tokens migration'));
    } finally { warn.mockRestore(); }
  });

  it('reads status when both output-token columns are absent', async () => {
    const select = jest.fn().mockImplementation((columns: string) => chain(columns.includes(',output_tokens,')
      ? { data: null, error: { code: '42703' } }
      : { data: { model: 'custom', provider: 'azure', used_tokens: 700,
        available_tokens: null, source: 'estimate', measured_at: timestamp(0) }, error: null }));
    (admin.from as jest.Mock).mockReturnValue({ select });
    const status = await new InstanceContextManager('instance', 'site').status();
    expect(status).toEqual(expect.objectContaining({ model: 'custom', usedTokens: 700, outputTokens: null,
      availableTokens: null, utilization: null }));
    expect(select).toHaveBeenCalledTimes(3);
  });

  it('keeps an available output reserve when only the output_tokens column is missing', async () => {
    const select = jest.fn().mockImplementation((columns: string) => chain(columns.includes(',output_tokens,')
      ? { data: null, error: { code: '42703', message: 'column instance_context_state.output_tokens does not exist' } }
      : { data: { model: 'custom', provider: 'azure', used_tokens: 700,
        available_tokens: 10000, reserved_output_tokens: 1024,
        source: 'estimate', measured_at: timestamp(0) }, error: null }));
    (admin.from as jest.Mock).mockReturnValue({ select });
    const status = await new InstanceContextManager('instance', 'site').status();
    expect(select).toHaveBeenCalledTimes(2);
    expect(status).toEqual(expect.objectContaining({ reservedOutputTokens: 1024,
      outputTokens: null, availableTokens: 10000 }));
  });

  it('persists only the exact contiguous IDs, then reads the summary', async () => {
    process.env.INSTANCE_CONTEXT_SUMMARY_MODEL = 'summary-model';
    (admin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'instance_context_state') return chain({ data: null, error: null });
      if (table === 'instance_logs') return chain({ data: [...logs].reverse(), error: null });
      return chain({ data: [{ id: 'memory', summary: 'Preserve the error and completed tool call.',
        end_at: logs[24].created_at, end_log_id: logs[24].id }], error: null });
    });
    (admin.rpc as jest.Mock).mockImplementation((name: string) => Promise.resolve({
      data: name === 'commit_instance_context_memory' ? true : [], error: null,
    }));
    const reader = new InstanceContextManager('instance', 'site');
    expect(await reader.compactHistoryBatch('azure', 'gpt-4o', null)).toBe(true);
    (admin.from as jest.Mock).mockReturnValueOnce(chain({ data: { cursor_at: timestamp(24), cursor_log_id: logs[24].id }, error: null }));
    const text = await reader.buildHistory('hello', 'azure', 'gpt-4o');
    expect(text).toContain('Preserve the error and completed tool call.');
    expect(admin.rpc).toHaveBeenCalledWith('commit_instance_context_memory', expect.objectContaining({
      p_log_ids: logs.slice(0, -15).map(log => log.id),
      p_end_log_id: logs[24].id,
    }));
    expect(AIAgentExecutor).toHaveBeenCalledTimes(1);
  });

  it('summarizes eligible history automatically with the effective Azure deployment when no summary model is configured', async () => {
    delete process.env.INSTANCE_CONTEXT_SUMMARY_MODEL;
    (admin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'instance_context_state') return chain({ data: null, error: null });
      if (table === 'instance_logs') return chain({ data: [...logs].reverse(), error: null });
      return chain({ data: [{ id: 'memory', summary: 'Preserve the error and completed tool call.',
        end_at: logs[24].created_at, end_log_id: logs[24].id }], error: null });
    });
    (admin.rpc as jest.Mock).mockImplementation((name: string) => Promise.resolve({
      data: name === 'commit_instance_context_memory' ? true : [], error: null,
    }));
    const reader = new InstanceContextManager('instance', 'site');
    expect(await reader.compactHistoryBatch('azure', 'private-gpt52-deployment', null)).toBe(true);
    (admin.from as jest.Mock).mockReturnValueOnce(chain({ data: { cursor_at: timestamp(24), cursor_log_id: logs[24].id }, error: null }));
    const text = await reader.buildHistory('hello', 'azure', 'private-gpt52-deployment');
    expect(AIAgentExecutor).toHaveBeenCalledWith({ provider: 'azure', model: 'private-gpt52-deployment', siteId: 'site' });
    expect((AIAgentExecutor as jest.Mock).mock.results[0].value.act).toHaveBeenCalledWith(
      expect.objectContaining({ enforceContextBudget: true, maxIterations: 1 }));
    expect(admin.rpc).toHaveBeenCalledWith('commit_instance_context_memory', expect.objectContaining({
      p_log_ids: logs.slice(0, -15).map(log => log.id),
    }));
    expect(text).toContain('Preserve the error and completed tool call.');
  });

  it('does not mistake a summary-model override for an Azure deployment switch', async () => {
    process.env.INSTANCE_CONTEXT_SUMMARY_MODEL = 'different-azure-name';
    (admin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'instance_context_state') return chain({ data: null, error: null });
      if (table === 'instance_logs') return chain({ data: [...logs].reverse(), error: null });
      return chain({ data: [{ id: 'memory', summary: 'Preserve the error and completed tool call.',
        end_at: logs[24].created_at, end_log_id: logs[24].id }], error: null });
    });
    (admin.rpc as jest.Mock).mockImplementation((name: string) => Promise.resolve({
      data: name === 'commit_instance_context_memory' ? true : [], error: null,
    }));
    await new InstanceContextManager('instance', 'site').compactHistoryBatch('azure', 'actual-deployment', null);
    expect(AIAgentExecutor).toHaveBeenCalledWith({ provider: 'azure', model: 'actual-deployment', siteId: 'site' });
  });

  it('fails closed if cursor exists but memory cannot be read', async () => {
    (admin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'instance_context_state') return chain({
        data: { cursor_at: timestamp(5), cursor_log_id: logs[5].id }, error: null,
      });
      if (table === 'instance_logs') return chain({ data: [...logs].reverse(), error: null });
      return chain({ data: [], error: null });
    });
    await expect(new InstanceContextManager('instance', 'site').buildHistory('hello', 'azure', 'gpt-4o'))
      .rejects.toThrow('Compacted context summary is missing');
    expect(admin.rpc).not.toHaveBeenCalled();
  });

  it('uses vector retrieval as optional historical evidence, keeping the latest memory', async () => {
    (admin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'instance_context_state') return chain({
        data: { cursor_at: timestamp(39), cursor_log_id: logs[39].id }, error: null,
      });
      if (table === 'instance_logs') return chain({ data: [], error: null });
      return chain({ data: [{ id: 'latest', summary: 'Current status: fixed.',
        end_at: timestamp(39), end_log_id: logs[39].id }], error: null });
    });
    const abortSignal = jest.fn().mockResolvedValue({ data: [
      { id: 'older', similarity: .8, summary: 'Earlier failed tool call.' },
    ], error: null });
    (admin.rpc as jest.Mock).mockReturnValueOnce({ abortSignal });
    const text = await new InstanceContextManager('instance', 'site').buildHistory('failed tool', 'azure', 'gpt-4o');
    expect(text).toContain('Current status: fixed.');
    expect(text).toContain('Related historical snapshot');
    expect(abortSignal).toHaveBeenCalledWith((EmbeddingsService.generateEmbeddings as jest.Mock).mock.calls[0][3].signal);
    expect(admin.rpc).toHaveBeenCalledWith('match_instance_context_memories', expect.objectContaining({
      p_instance_id: 'instance', p_site_id: 'site', p_limit: 3,
    }));
  });

  it('falls back to recent logs before the migration, without calling the compaction RPC', async () => {
    process.env.INSTANCE_CONTEXT_SUMMARY_MODEL = 'summary-model';
    (admin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'instance_context_state') return chain({
        data: null, error: { code: '42P01', message: 'relation does not exist' },
      });
      return chain({ data: [...logs].reverse(), error: null });
    });
    const text = await new InstanceContextManager('instance', 'site').buildHistory('hello', 'azure', 'gpt-4o');
    expect(text).toContain('RECENT INSTANCE HISTORY');
    expect(admin.rpc).not.toHaveBeenCalled();
  });

  it('does not claim a cursor when the database rejects a non-contiguous segment', async () => {
    process.env.INSTANCE_CONTEXT_SUMMARY_MODEL = 'summary-model';
    (admin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'instance_context_state') return chain({ data: null, error: null });
      if (table === 'instance_logs') return chain({ data: [...logs].reverse(), error: null });
      return chain({ data: [], error: null });
    });
    (admin.rpc as jest.Mock).mockResolvedValue({ data: false, error: null });
    expect(await new InstanceContextManager('instance', 'site').compactHistoryBatch('azure', 'gpt-4o', null)).toBe(false);
    const text = await new InstanceContextManager('instance', 'site').buildHistory('hello', 'azure', 'gpt-4o');
    expect(admin.rpc).toHaveBeenCalledWith('commit_instance_context_memory', expect.objectContaining({
      p_log_ids: logs.slice(0, -15).map(log => log.id),
    }));
    expect(text).toContain('tool_call:browser');
    expect(text).not.toContain('RELEVANT EARLIER MEMORY');
  });

  it('never tries to compact across a queued user action', async () => {
    process.env.INSTANCE_CONTEXT_SUMMARY_MODEL = 'summary-model';
    const queued = logs.map((log, index) => index === 10
      ? { ...log, details: { status: 'queued' } } : log);
    (admin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'instance_context_state') return chain({ data: null, error: null });
      if (table === 'instance_logs') return chain({ data: [...queued].reverse(), error: null });
      return chain({ data: [], error: null });
    });
    const text = await new InstanceContextManager('instance', 'site').buildHistory('hello', 'azure', 'gpt-4o');
    expect(await new InstanceContextManager('instance', 'site').compactHistoryBatch('azure', 'gpt-4o', null)).toBe(false);
    expect(admin.rpc).not.toHaveBeenCalled();
    expect(text).toContain('RECENT INSTANCE HISTORY');
  });

  it('does not compact a streaming log before its final checkpoint', async () => {
    process.env.INSTANCE_CONTEXT_SUMMARY_MODEL = 'summary-model';
    const streaming = logs.map((log, index) => index === 10
      ? { ...log, details: { streaming: true } } : log);
    (admin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'instance_context_state') return chain({ data: null, error: null });
      if (table === 'instance_logs') return chain({ data: [...streaming].reverse(), error: null });
      return chain({ data: [], error: null });
    });
    expect(await new InstanceContextManager('instance', 'site').compactHistoryBatch('azure', 'gpt-4o', null)).toBe(false);
    expect(admin.rpc).not.toHaveBeenCalled();
  });

  it('does not continue after a cursor with no log ID', async () => {
    (admin.from as jest.Mock).mockImplementation(() => chain({
      data: { cursor_at: timestamp(5), cursor_log_id: null }, error: null,
    }));
    await expect(new InstanceContextManager('instance', 'site').buildHistory('hello', 'azure', 'gpt-4o'))
      .rejects.toThrow('Context cursor is missing its log ID');
    expect(admin.rpc).not.toHaveBeenCalled();
  });

  it('rejects a summary that does not correspond to the current cursor', async () => {
    (admin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'instance_context_state') return chain({
        data: { cursor_at: timestamp(39), cursor_log_id: logs[39].id }, error: null,
      });
      if (table === 'instance_logs') return chain({ data: [], error: null });
      return chain({ data: [{ id: 'stale', summary: 'Incomplete memory',
        end_at: timestamp(38), end_log_id: logs[38].id }], error: null });
    });
    await expect(new InstanceContextManager('instance', 'site').buildHistory('hello', 'azure', 'gpt-4o'))
      .rejects.toThrow('Compacted context summary is missing');
  });

  it('reserves history budget for an older error outside the last 30 logs', async () => {
    const original = process.env.INSTANCE_CONTEXT_SUMMARY_MODEL;
    delete process.env.INSTANCE_CONTEXT_SUMMARY_MODEL;
    delete process.env.OPENROUTER_API_KEY;
    const history = logs.map((log, index) => index === 0
      ? { ...log, log_type: 'error', level: 'error', message: 'CRITICAL_FAILURE_FROM_EARLY_TURN' }
      : log);
    (admin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'instance_context_state') return chain({ data: null, error: null });
      if (table === 'instance_logs') return chain({ data: [...history].reverse(), error: null });
      return chain({ data: [], error: null });
    });
    try {
      const text = await new InstanceContextManager('instance', 'site').buildHistory('hello', 'azure', 'gpt-4o');
      expect(text).toContain('TACTICAL INSTANCE EVIDENCE');
      expect(text).toContain('CRITICAL_FAILURE_FROM_EARLY_TURN');
      expect(admin.rpc).not.toHaveBeenCalled();
    } finally {
      if (original === undefined) delete process.env.INSTANCE_CONTEXT_SUMMARY_MODEL;
      else process.env.INSTANCE_CONTEXT_SUMMARY_MODEL = original;
    }
  });

  it('never commits a log whose decision or tool result lies past the old excerpts', async () => {
    const decision = 'DECISION_AFTER_800_CHARS';
    const toolOutcome = 'RESULT_AFTER_400_CHARS';
    const toolArgument = 'ARGUMENT_AFTER_400_CHARS';
    const history = logs.map((log, index) => index === 0
      ? { ...log, message: `${'a'.repeat(820)}${decision}` }
      : index === 1 ? { ...log, log_type: 'tool_call', tool_name: 'browser',
        tool_args: { payload: `${'c'.repeat(430)}${toolArgument}` },
        tool_result: { payload: `${'b'.repeat(430)}${toolOutcome}` } } : log);
    (admin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'instance_context_state') return chain({ data: null, error: null });
      if (table === 'instance_logs') return chain({ data: [...history].reverse(), error: null });
      return chain({ data: [], error: null });
    });
    (admin.rpc as jest.Mock).mockResolvedValue({ data: false, error: null });
    await new InstanceContextManager('instance', 'site').compactHistoryBatch('azure', 'gpt-4o', null);
    const args = (AIAgentExecutor as jest.Mock).mock.results[0]?.value.act.mock.calls[0][0];
    if (args) {
      expect(args.prompt).toContain(decision);
      expect(args.prompt).toContain(toolArgument);
      expect(args.prompt).toContain(toolOutcome);
    } else {
      // If the first log cannot fit in the compaction request it must remain
      // un-compacted and visible, not be committed from a truncated excerpt.
      expect(admin.rpc).not.toHaveBeenCalledWith('commit_instance_context_memory', expect.anything());
    }
  });

  it('includes all un-compacted rows, including decisions earlier than the last 30', async () => {
    delete process.env.OPENROUTER_API_KEY;
    const history = logs.map((log, index) => index === 1
      ? { ...log, message: 'UNCOMPACTED_EARLY_DECISION' } : log);
    (admin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'instance_context_state') return chain({ data: null, error: null });
      if (table === 'instance_logs') return chain({ data: [...history].reverse(), error: null });
      return chain({ data: [], error: null });
    });
    const text = await new InstanceContextManager('instance', 'site').buildHistory('hello', 'azure', 'gpt-4o');
    expect(text).toContain('UNCOMPACTED_EARLY_DECISION');
    expect(admin.rpc).not.toHaveBeenCalled();
  });

  it('compacts only the oldest prefix after returning the original history', async () => {
    const many = Array.from({ length: 230 }, (_, index) => ({
      ...logs[0], id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      created_at: new Date(Date.UTC(2026, 8, 25, 12, 0, index)).toISOString(),
      message: `Decision ${index}`,
    }));
    let cursor: { cursor_at: string; cursor_log_id: string } | null = null;
    let memory: { id: string; summary: string; end_at: string; end_log_id: string } | null = null;
    const commits: string[][] = [];
    (admin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'instance_context_state') return chain({ data: cursor, error: null });
      if (table === 'instance_context_memories') return chain({ data: memory ? [memory] : [], error: null });
      if (table !== 'instance_logs') throw new Error(`Unexpected table: ${table}`);
      let sortAscending = false;
      let pageLimit = 200;
      let keyset: string | null = null;
      const query: any = {};
      query.select = query.eq = query.in = jest.fn().mockReturnValue(query);
      query.order = jest.fn((column: string, options: { ascending: boolean }) => {
        if (column === 'created_at') sortAscending = options.ascending;
        return query;
      });
      query.limit = jest.fn((size: number) => { pageLimit = size; return query; });
      query.range = jest.fn(() => chain({ data: [], error: null }));
      query.or = jest.fn((filter: string) => { keyset = filter; return query; });
      query.then = (resolve: (result: unknown) => unknown) => {
        const match = keyset?.match(/created_at\.(gt|lt)\.([^,]+),and\(created_at\.eq\.[^,]+,id\.(?:gt|lt)\.([^)]+)\)/);
        const filtered = many.filter(log => {
          const key = `${log.created_at}|${log.id}`;
          const bound = match ? `${match[2]}|${match[3]}` : null;
          return !bound || (match![1] === 'gt' ? key > bound : key < bound);
        });
        filtered.sort((a, b) => sortAscending
          ? a.id.localeCompare(b.id) : b.id.localeCompare(a.id));
        return Promise.resolve({ data: filtered.slice(0, pageLimit), error: null }).then(resolve);
      };
      return query;
    });
    (admin.rpc as jest.Mock).mockImplementation(async (name: string, params: any) => {
      if (name === 'match_instance_context_memories') return { data: [], error: null };
      expect(name).toBe('commit_instance_context_memory');
      const first = many.findIndex(log => cursor && log.id === cursor.cursor_log_id) + 1;
      const expected = many.slice(first, first + params.p_log_ids.length).map(log => log.id);
      expect(params.p_log_ids).toEqual(expected);
      commits.push(params.p_log_ids);
      cursor = { cursor_at: params.p_end_at, cursor_log_id: params.p_end_log_id };
      memory = { id: 'memory', summary: 'Earlier decisions saved.',
        end_at: params.p_end_at, end_log_id: params.p_end_log_id };
      return { data: true, error: null };
    });

    const reader = new InstanceContextManager('instance', 'site');
    expect(await reader.buildHistory('hello', 'azure', 'gpt-4o')).toContain('Decision 229');
    expect(commits).toHaveLength(0);
    expect(await reader.compactHistoryBatch('azure', 'gpt-4o', null)).toBe(true);
    const text = await reader.buildHistory('hello', 'azure', 'gpt-4o');
    expect(commits).toHaveLength(1);
    expect(commits[0][0]).toBe(many[0].id);
    expect(text).toContain('Earlier decisions saved.');
    expect(text).toContain('Decision 229');
  });

  it('pages back from the newest 200 when summarization is unavailable, preserving the first turn', async () => {
    delete process.env.OPENROUTER_API_KEY;
    const history = historyLogs(230);
    mockPagedLogs(history);

    const text = await new InstanceContextManager('instance', 'site').buildHistory('hello', 'azure', 'gpt-4o');
    expect(text).toContain('Decision 0');
    expect(text).toContain('Decision 229');
    expect(admin.rpc).not.toHaveBeenCalled();
  });

  it('pages back without a migration instead of dropping logs before the newest page', async () => {
    const history = historyLogs(230);
    mockPagedLogs(history);
    const pagedFrom = admin.from as jest.Mock;
    const from = pagedFrom.getMockImplementation()!;
    pagedFrom.mockImplementation((table: string) => table === 'instance_context_state'
      ? chain({ data: null, error: { code: '42P01', message: 'relation does not exist' } })
      : from(table));

    const text = await new InstanceContextManager('instance', 'site').buildHistory('hello', 'azure', 'gpt-4o');
    expect(text).toContain('Decision 0');
    expect(text).toContain('Decision 229');
    expect(admin.rpc).not.toHaveBeenCalled();
  });

  it('pages through rows sharing a timestamp without dropping the keyset boundary', async () => {
    delete process.env.OPENROUTER_API_KEY;
    const history = historyLogs(230).map(log => ({ ...log, created_at: timestamp(0) }));
    mockPagedLogs(history);

    const text = await new InstanceContextManager('instance', 'site').buildHistory('hello', 'azure', 'gpt-4o');
    expect(text).toContain('Decision 0');
    expect(text).toContain('Decision 29');
    expect(text).toContain('Decision 30');
    expect(text).toContain('Decision 229');
  });

  it('includes the unseen page if the database rejects compaction', async () => {
    const history = historyLogs(230);
    mockPagedLogs(history);
    (admin.rpc as jest.Mock).mockResolvedValue({ data: false, error: null });
    expect(await new InstanceContextManager('instance', 'site').compactHistoryBatch('azure', 'gpt-4o', null)).toBe(false);

    const text = await new InstanceContextManager('instance', 'site').buildHistory('hello', 'azure', 'gpt-4o');
    expect(admin.rpc).toHaveBeenCalledWith('commit_instance_context_memory', expect.anything());
    expect(text).toContain('Decision 0');
    expect(text).toContain('Decision 229');
    expect(text).not.toContain('RELEVANT EARLIER MEMORY');
  });

  it('loads only un-compacted pages after a cursor and skips queued actions', async () => {
    delete process.env.OPENROUTER_API_KEY;
    const history = historyLogs(240);
    history[12] = { ...history[12], details: { status: 'queued' } };
    const cursor = { cursor_at: history[4].created_at, cursor_log_id: history[4].id };
    const memory = { id: 'memory', summary: 'Earlier decisions saved.',
      end_at: cursor.cursor_at, end_log_id: cursor.cursor_log_id };
    mockPagedLogs(history, () => cursor, () => memory);
    (admin.rpc as jest.Mock).mockResolvedValue({ data: [], error: null });

    const text = await new InstanceContextManager('instance', 'site').buildHistory('hello', 'azure', 'gpt-4o');
    expect(text).toContain('Earlier decisions saved.');
    expect(text).toContain('Decision 5');
    expect(text).toContain('Decision 239');
    expect(text).not.toContain('[agent_action] "Decision 4"');
    expect(text).not.toContain('[agent_action] "Decision 12"');
    expect(admin.rpc).not.toHaveBeenCalledWith('commit_instance_context_memory', expect.anything());
  });

  it('preserves gaps across eleven separate answers, advancing by only one batch per maintenance pass', async () => {
    const history = historyLogs(2000);
    let cursor: { cursor_at: string; cursor_log_id: string } | null = null;
    let memory: { id: string; summary: string; end_at: string; end_log_id: string } | null = null;
    const commits: string[][] = [];
    mockPagedLogs(history, () => cursor, () => memory);
    (admin.rpc as jest.Mock).mockImplementation(async (name: string, params: any) => {
      if (name === 'match_instance_context_memories') return { data: [], error: null };
      expect(name).toBe('commit_instance_context_memory');
      const first = history.findIndex(log => cursor && log.id === cursor.cursor_log_id) + 1;
      expect(params.p_log_ids).toEqual(history.slice(first, first + params.p_log_ids.length).map(log => log.id));
      commits.push(params.p_log_ids);
      cursor = { cursor_at: params.p_end_at, cursor_log_id: params.p_end_log_id };
      memory = { id: 'memory', summary: 'Earlier decisions saved.',
        end_at: params.p_end_at, end_log_id: params.p_end_log_id };
      return { data: true, error: null };
    });

    const reader = new InstanceContextManager('instance', 'site');
    for (let i = 0; i < 11; i++) {
      expect(await reader.buildHistory('hello', 'azure', 'gpt-4o')).toContain('Decision 1999');
      expect(commits).toHaveLength(i);
      expect(await reader.compactHistoryBatch('azure', 'gpt-4o', reader.pendingCompaction!.cursorLogId)).toBe(true);
      expect(commits).toHaveLength(i + 1);
    }
    const text = await reader.buildHistory('hello', 'azure', 'gpt-4o');
    expect(commits).toHaveLength(11);
    expect(text).toContain('Earlier decisions saved.');
    // Timestamp/identity provenance increases the actual history budget. If the
    // remaining gap no longer fits, it must be explicitly retrievable, never
    // hidden by advancing the durable cursor over those uncommitted rows.
    if (text.includes('PARTIAL INSTANCE HISTORY')) {
      expect(text).toContain('instance_history');
      expect(text).toContain('NOT a complete transcript');
      expect(cursor!.cursor_log_id).toBe(history[commits.flat().length - 1].id);
      expect(commits.flat()).not.toContain(history[commits.flat().length].id);
    } else {
      expect(text).toContain(`Decision ${commits.flat().length}`);
    }
    expect(text).toContain('Decision 1999');
  });

  it('uses an explicit retrieval view when un-compacted history exceeds the bounded fallback', async () => {
    delete process.env.OPENROUTER_API_KEY;
    mockPagedLogs(historyLogs(2001));

    const text = await new InstanceContextManager('instance', 'site').buildHistory('hello', 'azure', 'gpt-4o');
    expect(text).toContain('PARTIAL INSTANCE HISTORY');
    expect(text).toContain('instance_history');
    expect(text).toContain('Decision 2000');
    expect(admin.rpc).not.toHaveBeenCalled();
    expect(AIAgentExecutor).not.toHaveBeenCalled();
  });

  it('answers from a bounded retrieval view for the 38,732-row legacy session without bootstrapping it', async () => {
    const history = historyLogs(38_732);
    history[0] = { ...history[0], log_type: 'user_action', message: `ORIGINAL_REQUEST ${'a'.repeat(53_506)}` };
    history[38_730] = { ...history[38_730], log_type: 'user_action', message: 'CURRENT_QUESTION' };
    history[38_729] = { ...history[38_729], log_type: 'tool_call', message: 'Huge tool response',
      tool_result: { payload: 'b'.repeat(204_000) } as any };
    mockPagedLogs(history);

    const text = await new InstanceContextManager('instance', 'site').buildHistory('CURRENT_QUESTION', 'azure', 'gpt-4o');
    expect(text).toContain('PARTIAL INSTANCE HISTORY');
    expect(text).toContain('ORIGINAL_REQUEST');
    expect(text).toContain('CURRENT_QUESTION');
    expect(text).toContain('EXCERPT');
    expect(estimateTokens(text)).toBeLessThanOrEqual(6000);
    expect(admin.from).toHaveBeenCalledTimes(7); // no memory lookup without a cursor
    expect(admin.rpc).not.toHaveBeenCalled();
    expect(AIAgentExecutor).not.toHaveBeenCalled();
  });

  it('summarizes an entire oversized first log alone instead of selecting an empty batch', async () => {
    const history = historyLogs(40);
    history[0] = { ...history[0], message: `${'a'.repeat(53_506)}END_OF_LARGE_LOG` };
    mockPagedLogs(history);
    (admin.rpc as jest.Mock).mockResolvedValue({ data: false, error: null });

    await new InstanceContextManager('instance', 'site').compactHistoryBatch('azure', 'gpt-4o', null);
    const act = (AIAgentExecutor as jest.Mock).mock.results[0].value.act;
    expect(act).toHaveBeenCalledWith(expect.objectContaining({ prompt: expect.stringContaining('END_OF_LARGE_LOG') }));
    expect(admin.rpc).toHaveBeenCalledWith('commit_instance_context_memory', expect.objectContaining({
      p_log_ids: [history[0].id], p_end_log_id: history[0].id,
    }));
  });

  it('does not compact an oversized row from an excerpt, even when a single page is too large', async () => {
    const history = historyLogs(40);
    history[0] = { ...history[0], log_type: 'user_action', message: `IMPORTANT_PREFIX ${'界'.repeat(200_000)}END_OF_LARGE_LOG` };
    mockPagedLogs(history);

    const text = await new InstanceContextManager('instance', 'site').buildHistory('hello', 'azure', 'gpt-4o');
    expect(await new InstanceContextManager('instance', 'site').compactHistoryBatch('azure', 'gpt-4o', null)).toBe(false);
    expect(text).toContain('IMPORTANT_PREFIX');
    expect(text).toContain(history[0].id);
    expect(text).toContain('EXCERPT');
    expect(estimateTokens(text)).toBeLessThanOrEqual(6000);
    expect(admin.rpc).not.toHaveBeenCalled();
    expect(AIAgentExecutor).not.toHaveBeenCalled();
  });

  it('retains readable cursor memory in retrieval mode without advancing it across omitted rows', async () => {
    const history = historyLogs(2100);
    const cursor = { cursor_at: history[4].created_at, cursor_log_id: history[4].id };
    const memory = { id: 'memory', summary: 'Earlier decisions saved.', end_at: cursor.cursor_at, end_log_id: cursor.cursor_log_id };
    mockPagedLogs(history, () => cursor, () => memory);
    (admin.rpc as jest.Mock).mockResolvedValue({ data: [], error: null });

    const text = await new InstanceContextManager('instance', 'site').buildHistory('hello', 'azure', 'gpt-4o');
    expect(text).toContain('Earlier decisions saved.');
    expect(text).toContain('PARTIAL INSTANCE HISTORY');
    expect(admin.rpc).not.toHaveBeenCalledWith('commit_instance_context_memory', expect.anything());
  });

  it('excludes queued user actions from a partial preview', async () => {
    const history = historyLogs(2100);
    history[2098] = { ...history[2098], log_type: 'user_action', message: 'QUEUED_ACTION', details: { status: 'queued' } };
    mockPagedLogs(history);

    const text = await new InstanceContextManager('instance', 'site').buildHistory('hello', 'azure', 'gpt-4o');
    expect(text).toContain('PARTIAL INSTANCE HISTORY');
    expect(text).not.toContain('QUEUED_ACTION');
  });

  it('does not hide a metadata query failure as an incomplete but successful context', async () => {
    mockPagedLogs(historyLogs(2100));
    const from = (admin.from as jest.Mock).getMockImplementation()!;
    (admin.from as jest.Mock).mockImplementation((table: string) => {
      const query = from(table);
      if (table === 'instance_logs') query.range = jest.fn(() => chain({ data: null, error: new Error('metadata unavailable') }));
      return query;
    });
    await expect(new InstanceContextManager('instance', 'site').buildHistory('hello', 'azure', 'gpt-4o'))
      .rejects.toThrow('metadata unavailable');
  });

  it('compacts a short oldest prefix before a queued row without reserving a second recent tail', async () => {
    const history = historyLogs(230);
    history[10] = { ...history[10], details: { status: 'queued' } };
    let cursor: { cursor_at: string; cursor_log_id: string } | null = null;
    let memory: { id: string; summary: string; end_at: string; end_log_id: string } | null = null;
    mockPagedLogs(history, () => cursor, () => memory);
    (admin.rpc as jest.Mock).mockImplementation(async (name: string, params: any) => {
      if (name === 'match_instance_context_memories') return { data: [], error: null };
      expect(params.p_log_ids).toEqual(history.slice(0, 10).map(log => log.id));
      cursor = { cursor_at: params.p_end_at, cursor_log_id: params.p_end_log_id };
      memory = { id: 'memory', summary: 'Prefix saved.', end_at: params.p_end_at, end_log_id: params.p_end_log_id };
      return { data: true, error: null };
    });

    const reader = new InstanceContextManager('instance', 'site');
    expect(await reader.compactHistoryBatch('azure', 'gpt-4o', null)).toBe(true);
    const text = await reader.buildHistory('hello', 'azure', 'gpt-4o');
    expect(AIAgentExecutor).toHaveBeenCalledTimes(1);
    expect(text).toContain('Prefix saved.');
    expect(text).toContain('Decision 229');
    expect(text).not.toContain('[agent_action] "Decision 10"');
  });

  it('retries legacy RPCs without retaining a reserve for a different model', async () => {
    (admin.rpc as jest.Mock).mockResolvedValueOnce({ error: { code: 'PGRST202', message: 'legacy signature' } })
      .mockResolvedValueOnce({ error: null });
    await new InstanceContextManager('instance', 'site').recordUsage({
      provider: 'gemini', model: 'gemini-3.1-pro-preview', usedTokens: 300,
      outputTokens: 12, availableTokens: 1_048_576, reservedOutputTokens: 0,
      utilization: 0, source: 'provider', measuredAt: timestamp(0),
    });
    expect((admin.rpc as jest.Mock).mock.calls[1][1]).not.toHaveProperty('p_reserved_output_tokens');
    // The forward-only SQL migration clears reserved_output_tokens on this path.
  });
});