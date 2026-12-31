import { z } from 'zod';
import type { Message } from '@/lib/custom-automation/executor/types';

const file = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,95}\.(txt|md|csv)$/i);
const line = z.number().int().min(1).max(65536).optional();
const path = z.literal('.').optional();
const limit = z.number().int().min(1).max(50).optional();
const content = z.string().max(4000);
const schemas = {
  list_files: z.object({path,limit}).strict(),
  read_files: z.object({files:z.array(z.object({path:file,startLine:line,endLine:line}).strict()).length(1)}).strict(),
  search: z.object({path,query:z.string().min(1).max(200),caseSensitive:z.boolean().optional(),limit}).strict(),
  apply_patch: z.object({changes:z.array(z.discriminatedUnion('operation',[
    z.object({operation:z.literal('create'),path:file,content}).strict(),
    z.object({operation:z.literal('replace'),path:file,oldText:content.min(1),newText:content}).strict(),
  ])).length(1)}).strict(),
};
const descriptions = {
  list_files:'List eligible text documents at the root of the selected folder.',
  read_files:'Read one text document with optional inclusive one-based startLine/endLine.',
  search:'Search literal text in eligible documents in the folder. No regex.',
  apply_patch:'Propose one create or exact unique text replacement. Requires native approval.',
};
export const desktopTools = (Object.keys(schemas) as (keyof typeof schemas)[]).map(name => ({
  name, description:descriptions[name], parameters:schemas[name],
  async execute(): Promise<never> { throw Error('Native execution only'); },
}));
export type Proposal = { call:string; name:keyof typeof schemas; args:Record<string,unknown> };

export function parseProposal(messages: Message[]): Proposal | undefined {
  const calls = messages.at(-1)?.tool_calls;
  if (!calls?.length) return;
  const call = calls[0];
  if (calls.length === 1 && call.type === 'function' && call.id && call.id.length <= 200 &&
      !messages.slice(0,-1).some(m => m.tool_call_id === call.id)) {
    const tool = desktopTools.find(t => t.name === call.function?.name);
    if (tool) {
      try {
        const args = tool.parameters.parse(JSON.parse(call.function.arguments));
        if (!('files' in args) || (args.files[0].startLine ?? 1) <= (args.files[0].endLine ?? Infinity)) {
          return {call:call.id,name:tool.name,args};
        }
      } catch { /* Do not reflect invalid arguments. */ }
    }
  }
  for (const item of calls) messages.push({role:'tool',tool_call_id:item.id,
    content:JSON.stringify({success:false,executed:false,error:'Send one valid folder operation at a time.'})});
}