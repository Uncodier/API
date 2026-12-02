// Keep this separator in sync with market-fit/app/content/instructions-history.ts.
const separator = '\n\n## AI revision history (managed)\n\n';
const originalHeading = '### Original version';
const archiveHeading = '### Earlier versions';
const keepFull = 3;
const fullBudget = 60_000;
const keepSummaries = 12;

export type Revision = { title: string; description: string | null; text: string | null };
type Entry = { number: number; body: string; summary: boolean };

function snapshot(doc: Revision) {
  return `Title: ${doc.title}\nDescription: ${doc.description ?? ''}\n\n${doc.text ?? ''}`;
}

// Indent every line so text from a document cannot become a history delimiter.
function block(text: string) {
  return text.split('\n').map(line => `    ${line}`).join('\n');
}

function short(text: string, max: number) {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= max) return normalized;
  const clipped = normalized.slice(0, max - 1);
  const word = clipped.lastIndexOf(' ');
  return `${word > max / 2 ? clipped.slice(0, word) : clipped.replace(/[\uD800-\uDBFF]$/, '')}…`;
}

function summarize(fullBody: string) {
  const raw = fullBody.split('\n').map(line => line.slice(4)).join('\n');
  const split = raw.indexOf('\n\n');
  const header = split < 0 ? raw : raw.slice(0, split);
  const text = split < 0 ? '' : raw.slice(split + 2);
  const units = text.split(/\r?\n+|(?<=[.!?])\s+/u).map(line => line.trim()).filter(Boolean);
  const samples = [...new Set([units[0], units[Math.floor(units.length / 2)], units.at(-1)])]
    .filter((line): line is string => Boolean(line));
  return block([
    short(header, 360),
    ...samples.map(line => `• ${short(line, 180)}`),
  ].join('\n'));
}

function parseHistory(instructions: string, before: Revision) {
  const at = instructions.lastIndexOf(separator);
  const initial = { notes: instructions, original: block(snapshot(before)), archived: '', entries: [] as Entry[] };
  if (at < 0) return initial;
  const parts = instructions.slice(at + separator.length).split(/\n\n(?=### )/);
  const [first, ...rest] = parts;
  if (!first.startsWith(`${originalHeading}\n`) || !first.slice(originalHeading.length + 1).startsWith('    ')) return initial;
  const entries: Entry[] = [];
  let archived = '';
  for (const part of rest) {
    const end = part.indexOf('\n');
    if (end < 0) return initial;
    const heading = part.slice(0, end);
    const body = part.slice(end + 1);
    if (!body.split('\n').every(line => line.startsWith('    '))) return initial;
    if (heading === archiveHeading && !archived && entries.length === 0) {
      archived = body;
      continue;
    }
    const version = /^### Version ([1-9]\d*)( \(summary\))?$/.exec(heading);
    const number = Number(version?.[1]);
    if (!version || !Number.isSafeInteger(number) || number <= (entries.at(-1)?.number ?? 0)) return initial;
    entries.push({ number, body, summary: Boolean(version[2]) });
  }
  return { notes: instructions.slice(0, at), original: first.slice(originalHeading.length + 1), archived, entries };
}

export function recordRevision(instructions: string | null, before: Revision, after: Revision) {
  const history = parseHistory(instructions ?? '', before);
  const { entries } = history;
  for (const doc of [before, after]) {
    const body = block(snapshot(doc));
    const previous = entries.at(-1);
    if (body === (previous?.body ?? history.original)) continue;
    entries.push({ number: (previous?.number ?? 0) + 1, body, summary: false });
  }

  let fullCount = 0;
  let fullSize = 0;
  let compacting = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.summary) { compacting = true; continue; }
    if (!compacting && (fullCount === 0 || (fullCount < keepFull && fullSize + entry.body.length <= fullBudget))) {
      fullCount++;
      fullSize += entry.body.length;
    } else {
      compacting = true;
      entry.body = summarize(entry.body);
      entry.summary = true;
    }
  }

  const overflow = entries.filter(entry => entry.summary).length - keepSummaries;
  if (overflow > 0) {
    const [first, ...removed] = entries.splice(0, overflow);
    const last = removed.at(-1) ?? first;
    const lastRange = /^    Versions (\d+)–\d+/.exec(history.archived);
    const firstExcerpt = history.archived.split('\n')[1] ?? first.body.split('\n')[0];
    history.archived = [
      `    Versions ${lastRange?.[1] ?? first.number}–${last.number} (condensed)`,
      firstExcerpt,
      ...last.body.split('\n'),
    ].join('\n');
  }

  return history.notes + separator + [
    `${originalHeading}\n${history.original}`,
    ...(history.archived ? [`${archiveHeading}\n${history.archived}`] : []),
    ...entries.map(({ number, body, summary }) => `### Version ${number}${summary ? ' (summary)' : ''}\n${body}`),
  ].join('\n\n');
}