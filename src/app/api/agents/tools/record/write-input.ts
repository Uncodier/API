import { z } from 'zod';

export const recordWriteProperties = {
  category_id: { type: 'string', description: 'Active category UUID, required for create and EACH bulk_create item. Use record_category.list to find it. Never guess or use a category name here.' },
  title: { type: 'string', description: 'Record title (required for create)' },
  content: { type: 'string', description: 'Native Texto/Contenido: the Markdown body of the record document. Stored in description, not summary or data. Use an empty string to clear.' },
  text: { type: 'string', description: 'Alias of content for the native document body.' },
  description: { type: 'string', description: 'Storage name for the native document body (same value as content/text).' },
  summary: { type: 'string', description: 'Separate short factual summary; not the document body.' },
  data: { type: 'object', description: 'Dynamic category fields (replaces the data object).' },
  relations: { type: 'object', description: 'Relations to other entities (replaces the relations object).' },
  status: { type: 'string', description: 'Record status, e.g. draft, active or archived.' },
};

const recordId = z.string().uuid();
const fields = z.object({
  title: z.string().optional(), category_id: recordId.nullable().optional(),
  content: z.string().optional(), text: z.string().optional(), description: z.string().optional(),
  summary: z.string().optional(), data: z.record(z.unknown()).optional(),
  relations: z.record(z.unknown()).optional(), status: z.string().optional(),
});
export const createRecordFields = {
  title: z.string().refine(value => value.trim().length > 0),
  category_id: recordId,
};
const create = fields.extend(createRecordFields);
const update = fields.extend({ record_id: recordId });
const remove = z.object({ record_id: recordId });

function nativeBody<T extends z.infer<typeof fields>>(fields: T) {
  const { content, text, ...rest } = fields;
  const values = [content, text, rest.description].filter(v => v !== undefined);
  if (new Set(values).size > 1) throw new Error('content, text and description refer to the same native body; provide one value');
  return values.length ? { ...rest, description: values[0] } : rest;
}

export const batchLimit = 25;
export type WriteAction = 'create' | 'update' | 'delete';
export function parseWrite(action: WriteAction, raw: unknown, strict = false) {
  switch (action) {
    case 'create': return nativeBody((strict ? create.strict() : create).parse(raw));
    case 'update': {
      const parsed = nativeBody((strict ? update.strict() : update).parse(raw));
      if (Object.keys(parsed).length === 1) throw new Error('update requires at least one writable field');
      return parsed;
    }
    case 'delete': return (strict ? remove.strict() : remove).parse(raw);
  }
}

export function parseBatch(action: WriteAction, raw: unknown) {
  const items = z.array(z.unknown()).min(1).max(batchLimit).parse(raw).map(item => parseWrite(action, item, true));
  const ids = items.flatMap(item => 'record_id' in item ? [item.record_id.toLowerCase()] : []);
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate record_id in batch');
  return items;
}