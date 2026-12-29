import { createRecordCore } from './create/core';
import { getRecordsCore } from './get/core';
import { invalidRecordArguments, recordReadBounds } from './read-input';
import { updateRecordCore } from './update/core';
import { deleteRecordCore } from './delete/core';
import { listRecordNodesCore, updateRecordNodeCore } from './diagram/core';
import { batchLimit, createRecordFields, parseBatch, parseWrite, recordWriteProperties, type WriteAction } from './write-input';

interface RecordFields {
  record_id?: string;
  category_id?: string;
  title?: string;
  content?: string;
  text?: string;
  description?: string;
  summary?: string;
  data?: Record<string, unknown>;
  relations?: Record<string, unknown>;
  status?: string;
}
interface RecordArguments extends RecordFields {
  apply?: boolean;
  query?: string;
  category_name?: string;
  data_filter?: Record<string, unknown>;
  items?: RecordFields[];
  node_id?: string;
  revision?: number;
  limit?: number;
  offset?: number;
}
type NewRecord = RecordFields & { title: string; category_id: string };
export type RecordToolParams = RecordArguments & (
  | ({ action: 'create' } & NewRecord)
  | { action: 'bulk_create'; items: NewRecord[] }
  | { action: Exclude<WriteAction, 'create'> | 'list' | 'search' | 'bulk_update' | 'bulk_delete' | 'list_nodes' | 'update_node' }
);

const writers = { create: createRecordCore, update: updateRecordCore, delete: deleteRecordCore };
type RowWriter = typeof createRecordCore;
export type PlanRecordWriter = (action: 'create' | 'update', params: unknown, write: RowWriter, batch?: object) =>
  Promise<{ success: true; data: { id: string }; orphan_effect_receipt: { tool: 'record'; operation: string; outcome: string; reused?: true; message?: string } }>;
const recordIdProperty = { type: 'string', description: 'Record UUID (required for update, delete and both node actions)' };
const createRequired = Object.keys(createRecordFields);
function batchRequirements(required: string[]) {
  return { required: ['items'], properties: { items: { type: 'array', items: { type: 'object', required } } } };
}
function invalidCreate() {
  return {
    ...invalidRecordArguments('Each create needs a nonblank title and an active category_id UUID. Use record_category.list to find the unambiguous matching category. Do not guess an ID. Supply one body value and no node fields.'),
    automatic_retry: false,
  };
}

function checkActionFields(args: RecordToolParams) {
  if ((args.node_id !== undefined || args.revision !== undefined) && args.action !== 'list_nodes' && args.action !== 'update_node') {
    throw new Error('Use update_node to edit a node; update edits the parent record');
  }
  if (args.items !== undefined && !args.action.startsWith('bulk_')) throw new Error('items requires a bulk action');
}

export type RecordTrash = (ids: string[], apply: boolean) => Promise<Record<string, unknown>>;

export function recordTool(site_id: string, actor_id?: string, beforeEffect?: (operation: unknown) => Promise<void>, planWrite?: PlanRecordWriter, trash?: RecordTrash) {
  return {
    name: 'record',
    requestOperation: (args: RecordToolParams) => args.action === 'list' ? 'independent-read' as const : undefined,
    requiredByAction: {
      create: createRequired, bulk_create: batchRequirements(createRequired),
      update: ['record_id'], delete: ['record_id'], search: ['query'],
      bulk_update: batchRequirements(['record_id']), bulk_delete: batchRequirements(['record_id']),
      list_nodes: ['record_id'], update_node: ['record_id', 'node_id', 'revision', 'content'],
    },
    description: 'Create native Records with title and category_id. If the UUID is unknown, use record_category.list first. Use a clear match; ask if ambiguous. Never invent IDs. List by category_name or category_id; search by meaning with query and the same filters. Put filters in the record arguments, not the tools router. Do not drop a requested filter. Search ranks indexed records, not memories. Also update individually or in batches. Native Texto/Contenido is content (returned as description). Canvas node bodies are separate: list_nodes then update_node. Delete and bulk_delete preview moving records to Trash. Show the selection and ask naturally. Only if the next user reply clearly approves that unchanged selection repeat with apply=true. Never claim a proposal was executed.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'list', 'search', 'update', 'delete', 'bulk_create', 'bulk_update', 'bulk_delete', 'list_nodes', 'update_node'] },
        record_id: recordIdProperty,
        ...(trash && { apply: { type: 'boolean' } }),
        ...recordWriteProperties,
        title: { type: 'string', description: 'List/search: literal case-insensitive title substring. Create/update: record title (required for create).' },
        category_name: { type: 'string', description: 'List/search only. Exact category name, case-insensitive (e.g. Facturas). Use this OR category_id, never both. For a partial name use record_category.list first.' },
        query: { type: 'string', maxLength: recordReadBounds.query, description: 'Search only, required. Natural-language meaning to find. For an exhaustive category listing use list without query.' },
        data_filter: { type: 'object', description: 'List/search only. Match records whose dynamic data contains all these JSON fields and values, e.g. {"period":"Q3"}. Use data only for writes.' },
        items: {
          type: 'array', minItems: 1, maxItems: batchLimit,
          items: { type: 'object', properties: { record_id: recordIdProperty, ...recordWriteProperties }, additionalProperties: false },
          description: `Required for bulk actions only (1-${batchLimit}). Each create needs title and category_id; each update needs a unique record_id and its own changed fields; each delete needs only record_id. Bulk create and update are non-atomic: inspect per-item results before retrying.`,
        },
        node_id: { type: 'string', description: 'Canvas node UUID from list_nodes. update_node changes only that node’s content.' },
        revision: { type: 'integer', description: 'Required for update_node: diagram revision from list_nodes. Pass new node Markdown in content.' },
        limit: { type: 'integer', minimum: 1, maximum: recordReadBounds.limit, description: 'Page size. Default: 50 for list, 10 for search.' },
        offset: { type: 'integer', minimum: 0, maximum: recordReadBounds.offset, description: 'Number of matches to skip for list/search, default 0. Keep all filters unchanged when paging.' },
      },
      required: ['action'],
    },
    execute: async (args: RecordToolParams) => {
      if (args.apply !== undefined && (!trash || typeof args.apply !== 'boolean' || !['delete', 'bulk_delete'].includes(args.action))) {
        return invalidRecordArguments('Apply is only available for reviewed Trash requests in live Ask.');
      }
      if (args.action === 'list' || args.action === 'search') return getRecordsCore(site_id, args);
      if (args.query !== undefined || args.category_name !== undefined || args.data_filter !== undefined) {
        return invalidRecordArguments('query, category_name and data_filter are read-only. Use list or search; writes use explicit record and category IDs.');
      }
      if (args.action === 'create' || ((beforeEffect || planWrite) && args.action === 'update')) {
        let fields;
        try {
          checkActionFields(args);
          fields = parseWrite(args.action, args);
        } catch {
          if (args.action === 'create') return invalidCreate();
          return { success: false, executed: false, effectStarted: false, code: 'INVALID_TOOL_ARGUMENTS',
            recovery: { action: 'fix_arguments' }, error: 'Update needs a record UUID and changed fields. Use valid category IDs, one body value and no batch or node fields.' };
        }
        const params = { ...fields, site_id, actor_id };
        return planWrite ? planWrite(args.action, params, writers[args.action]) : writers[args.action](params, beforeEffect);
      }
      checkActionFields(args);
      if (trash && (args.action === 'delete' || args.action === 'bulk_delete')) {
        const rows = args.action === 'delete' ? [parseWrite('delete', args)] : parseBatch('delete', args.items);
        return trash(rows.map(row => {
          if (!('record_id' in row)) throw Error('Missing record ID');
          return row.record_id.toLowerCase();
        }), args.apply === true);
      }
      switch (args.action) {
        case 'list_nodes': return listRecordNodesCore({ site_id, record_id: args.record_id, node_id: args.node_id });
        case 'update_node': return updateRecordNodeCore({ site_id, record_id: args.record_id, node_id: args.node_id, revision: args.revision, content: args.content });
        case 'update': case 'delete':
          return writers[args.action]({ ...parseWrite(args.action, args), site_id, actor_id });
        case 'bulk_create': case 'bulk_update': case 'bulk_delete': {
          if (args.action === 'bulk_delete') {
            const items = parseBatch('delete', args.items);
            const results = await Promise.all(items.map((item, index) => deleteRecordCore({ ...item, site_id, actor_id }).then(proposal => ({ index, ...proposal }))));
            return { success: false, executed: false, code: 'RECORD_TRASH_CONFIRMATION_REQUIRED', results };
          }
          const action = ({ bulk_create: 'create', bulk_update: 'update' } as const)[args.action];
          let items;
          try {
            items = parseBatch(action, args.items);
          } catch (error) {
            if (action === 'create') return invalidCreate();
            throw error;
          }
          const results = [];
          for (const [index, item] of items.entries()) {
            const record_id = 'record_id' in item ? item.record_id : undefined;
            if (planWrite) {
              // Do not catch a failed/uncertain item and dispatch the rest of
              // the batch. The plan must retain its consumed running fence.
              const reply = await planWrite(action, { ...item, site_id, actor_id }, writers[action], items);
              results.push({ index, record_id: reply.data.id, success: true, orphan_effect_receipt: reply.orphan_effect_receipt });
              continue;
            }
            try {
              const result = await writers[action]({ ...item, site_id, actor_id });
              const id = record_id ?? ('data' in result && result.data && typeof result.data === 'object' && 'id' in result.data ? result.data.id : undefined);
              if (!id) throw new Error('Record ID was not confirmed');
              results.push({ index, record_id: id, success: true });
            } catch (error) {
              results.push({ index, record_id, success: false, error: error instanceof Error ? error.message : 'Record operation failed' });
            }
          }
          return { success: results.every(r => r.success), results };
        }
        default: throw new Error(`Invalid action: ${args.action}`);
      }
    },
  };
}