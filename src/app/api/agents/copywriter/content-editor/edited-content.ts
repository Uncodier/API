import { z } from 'zod';
import type { Revision } from './revision-history';

const fields = z.object({
  title: z.string().max(1_000).optional(),
  description: z.string().max(20_000).nullable().optional(),
  text: z.string().max(200_000).optional(),
});

export function readEditedContent(results: unknown, before: Revision) {
  if (!Array.isArray(results)) return null;
  for (const result of results) {
    const candidates: unknown[] = [result?.content, result];
    for (const serialized of [result?.text, result?.content, result?.response, result?.result]) {
      if (typeof serialized !== 'string' || !serialized.trimStart().startsWith('{')) continue;
      try { candidates.unshift(JSON.parse(serialized)); } catch { /* Ignore invalid envelopes. */ }
    }
    for (const candidate of candidates) {
      const parsed = fields.safeParse(candidate);
      if (!parsed.success) continue;
      const value = parsed.data;
      if (!value.title?.trim() && value.description === undefined && !value.text?.trim()) continue;
      const title = value.title?.trim() ? value.title : before.title;
      const text = value.text?.trim() ? value.text : before.text;
      const description = value.description === undefined ? before.description : value.description;
      if (title.trim() && title.length <= 1_000 && text?.trim() && text.length <= 200_000
        && (description === null || description.length <= 20_000)) {
        return { title, description, text };
      }
    }
  }
  return null;
}