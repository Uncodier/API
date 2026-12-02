import { recordRevision } from '../revision-history';

const draft = (n: number, text = `Copy ${n}. Middle ${n}. End ${n}.`) => ({
  title: `Title ${n}`, description: `Description ${n}`, text,
});

it('preserves notes and exact original, including strings that look like history headings', () => {
  const original = draft(0, 'Opening\n\n### Version 50\n    Indented\n\n## AI revision history (managed)\n\nClosing');
  const first = recordRevision('My notes\n', original, draft(1));
  const updated = recordRevision(first, draft(1), draft(2));
  expect(updated.startsWith('My notes\n\n\n## AI revision history (managed)')).toBe(true);
  expect(updated).toContain('    Opening\n    \n    ### Version 50\n        Indented');
  expect(updated.match(/^### Original version$/gm)).toHaveLength(1);
  expect(updated.match(/^### Version \d+$/gm)).toEqual(['### Version 1', '### Version 2']);
  expect(recordRevision(updated, draft(2), draft(2))).toBe(updated);
});

it('captures a manual edit before the next generated version', () => {
  const first = recordRevision(null, draft(0), draft(1));
  const second = recordRevision(first, draft(2), draft(3));
  expect(second).toContain('### Version 2\n    Title: Title 2');
  expect(second).toContain('### Version 3\n    Title: Title 3');
});

it('keeps recent versions exact and earlier versions as bounded extracts', () => {
  let history = '';
  for (let n = 1; n <= 35; n++) history = recordRevision(history, draft(n - 1), draft(n));
  expect(history).toContain('Versions 1–20 (condensed)');
  expect(history).toContain('### Version 21 (summary)\n    Title: Title 21 Description: Description 21\n    • Copy 21.');
  expect(history.match(/^### Version \d+ \(summary\)$/gm)).toHaveLength(12);
  expect(history.match(/^### Version \d+$/gm)).toEqual(['### Version 33', '### Version 34', '### Version 35']);
  expect(history).toContain('    Copy 0. Middle 0. End 0.');
});

it('never truncates the original or newest version even if they exceed the history budget', () => {
  const original = draft(0, 'A'.repeat(70_000));
  const latest = draft(2, 'B'.repeat(70_000));
  const history = recordRevision(recordRevision(null, original, draft(1)), draft(1), latest);
  expect(history).toContain(original.text);
  expect(history).toContain(latest.text);
  expect(history).toContain('### Version 1 (summary)');
});