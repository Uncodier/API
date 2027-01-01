import { z } from 'zod';

export const operationName = z.string().regex(/^[a-zA-Z0-9_.:-]{1,100}$/);
export const objectiveSchema = z.object({
  kind:z.enum(['answer','deliverable','execute','change']),
  criteria:z.array(z.string().trim().min(1).max(300)).max(20),
  operations:z.array(z.object({
    tool:operationName, action:operationName, count:z.number().int().nonnegative().safe(),
    quantity:z.enum(['exact','minimum','unspecified']),
  }).strict()).max(20),
  qualitative:z.boolean(),
}).strict();

export type WorkingObjective = z.infer<typeof objectiveSchema> & { request:string };
const inference = z.object({ eventId:z.string().uuid(), request:z.string().min(1).max(65536) });
export const objectiveCheckpoint = z.union([
  inference.extend({status:z.literal('running')}).strict(),
  inference.extend({status:z.literal('ready'),...objectiveSchema.shape}).strict().refine(goal=>{
    if ((goal.kind==='answer' || goal.kind==='deliverable') && goal.operations.length) return false;
    const seen = new Set<string>();
    return goal.operations.every(op=>{
      const key=JSON.stringify([op.tool,op.action.replace(/^bulk_/,'')]);
      if (seen.has(key) || (op.count === 0) !== (op.quantity === 'unspecified')) return false;
      seen.add(key);
      return true;
    });
  }),
]);
export type ObjectiveCheckpoint = z.infer<typeof objectiveCheckpoint>;