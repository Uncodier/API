import { createRecordCore } from './create/core';
import { getRecordsCore } from './get/core';
import { updateRecordCore } from './update/core';
import { deleteRecordCore } from './delete/core';
import { listRecordNodesCore, updateRecordNodeCore } from './diagram/core';
import { batchLimit, parseBatch, parseWrite, recordWriteProperties, type WriteAction } from './write-input';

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
export interface RecordToolParams extends RecordFields {
  action: WriteAction | 'list' | 'bulk_create' | 'bulk_update' | 'bulk_delete' | 'list_nodes' | 'update_node';
  items?: RecordFields[];
  node_id?: string;
  revision?: number;
  limit?: number;
  offset?: number;
}

const writers = { create: createRecordCore, update: updateRecordCore, delete: deleteRecordCore };
const recordIdProperty = { type: 'string', description: 'Record UUID (required for update, delete and both node actions)' };

function checkActionFields(args: RecordToolParams) {
  if ((args.node_id !== undefined || args.revision !== undefined) && args.action !== 'list_nodes' && args.action !== 'update_node') {
    throw new Error('Use update_node to edit a node; update edits the parent record');
  }
  if (args.items !== undefined && !args.action.startsWith('bulk_')) throw new Error('items requires a bulk action');
}

export function recordTool(site_id: string, actor_id?: string, beforeEffect?: (operation: unknown) => Promise<void>) {
  return {
    name: 'record',
    description: 'Manage record documents and their structured fields individually or in batches. Native Texto/Contenido is content (returned as description). Canvas node bodies are separate: list_nodes then update_node. Delete prepares an explicit confirmation to move the specified record to Trash. Never claim a proposal was executed.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'list', 'update', 'delete', 'bulk_create', 'bulk_update', 'bulk_delete', 'list_nodes', 'update_node'] },
        record_id: recordIdProperty,
        ...recordWriteProperties,
        items: {
          type: 'array', minItems: 1, maxItems: batchLimit,
          items: { type: 'object', properties: { record_id: recordIdProperty, ...recordWriteProperties }, additionalProperties: false },
          description: `Required for bulk actions only (1-${batchLimit}). Each create needs title; each update needs a unique record_id and its own changed fields; each delete needs only record_id. Non-atomic: inspect per-item results before retrying.`,
        },
        node_id: { type: 'string', description: 'Canvas node UUID from list_nodes. update_node changes only that node’s content.' },
        revision: { type: 'integer', description: 'Required for update_node: diagram revision from list_nodes. Pass new node Markdown in content.' },
        limit: { type: 'number', description: 'Limit results for list action' },
        offset: { type: 'number', description: 'Offset results for list action' },
      },
      required: ['action'],
    },
    execute: async (args: RecordToolParams) => {
      if (beforeEffect && (args.action === 'create' || args.action === 'update')) {
        let fields;
        try {
          checkActionFields(args);
          fields = parseWrite(args.action, args);
        } catch {
          return { success: false, executed: false, effectStarted: false, code: 'INVALID_TOOL_ARGUMENTS',
            recovery: { action: 'fix_arguments' }, error: 'Create needs a nonempty title. Update needs a record UUID and changed fields. Use valid category IDs, one body value and no batch or node fields.' };
        }
        return writers[args.action]({ ...fields, site_id, actor_id }, beforeEffect);
      }
      checkActionFields(args);
      switch (args.action) {
        case 'list': return getRecordsCore({ ...args, site_id });
        case 'list_nodes': return listRecordNodesCore({ site_id, record_id: args.record_id, node_id: args.node_id });
        case 'update_node': return updateRecordNodeCore({ site_id, record_id: args.record_id, node_id: args.node_id, revision: args.revision, content: args.content });
        case 'create': case 'update': case 'delete':
          return writers[args.action]({ ...parseWrite(args.action, args), site_id, actor_id });
        case 'bulk_create': case 'bulk_update': case 'bulk_delete': {
          if (args.action === 'bulk_delete') {
            const items = parseBatch('delete', args.items);
            const results = await Promise.all(items.map((item, index) => deleteRecordCore({ ...item, site_id, actor_id }).then(proposal => ({ index, ...proposal }))));
            return { success: false, executed: false, code: 'RECORD_TRASH_CONFIRMATION_REQUIRED', results };
          }
          const action = ({ bulk_create: 'create', bulk_update: 'update' } as const)[args.action];
          const items = parseBatch(action, args.items);
          const results = [];
          for (const [index, item] of items.entries()) {
            const record_id = 'record_id' in item ? item.record_id : undefined;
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