import manifest from './platform-manifest.json' with { type: 'json' };
import type { ToolScreenAccess } from '@/app/api/agents/tools/router/screen-access';
import { relevantScreensForTool } from './screen-relevance';
import { searchSkillsByKeywords } from '@/lib/services/skill-keyword-search';
import { SkillsService } from '@/lib/services/skills-service';

type App = typeof manifest.apps[number];
type Candidate = { name: string; description: string; category: string; actions?: string[] };
type Options = { query?: string; screen?: string };
export type PlatformContext = { access: ToolScreenAccess | null; intent?: string; skills: boolean };
const identifier = /^[a-zA-Z][a-zA-Z0-9_-]{0,79}$/;
const noise = new Set(('the and for with how can from have want need does what this that business my our help please ' +
  'para las los por con del una que como quiero necesito mis negocio empresa gestionar manage').split(' '));
const shortTerms = new Set(['hr', 'ai', 'qa', 'ui', 'db', 'qr']);

function terms(text: string) {
  return new Set(text.replace(/([a-z])([A-Z])/g, '$1 $2').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().split(/[^a-z0-9]+/).filter(word => (word.length > 2 || shortTerms.has(word)) && !noise.has(word)));
}

// Vocabulary bridges, not mappings to particular tools. A new registration can match these too.
function intentTerms(query: string) {
  const words = terms(query.slice(0, 1600));
  for (const group of ['stockouts stock replenishment reabastecimiento existencias inventario inventory',
    'purchasing procurement compras purchase', 'reservas reserva reservations booking bookings',
    'appointments citas', 'clientes customers', 'proveedores suppliers', 'orders pedidos', 'payments pagos',
    'envios shipments entregas deliveries']) {
    const synonyms = group.split(' ');
    if (synonyms.some(word => words.has(word))) synonyms.forEach(word => words.add(word));
  }
  return words;
}

// Only public, build-owned metadata may be shared across actors. Never cache an access decision.
const apps = (manifest.version === 1 ? manifest.apps : []).map(app => ({
  app, names: terms([app.key, app.title, app.aliases[0]].join(' ')),
  related: terms([app.area, ...app.groups, ...app.aliases.slice(1)].join(' ')),
  questions: terms(app.faq.map(item => item.question).join(' ')),
}));

function score(words: Set<string>, index: Set<string>) {
  let matches = 0;
  for (const word of words) if (index.has(word)) matches++;
  return matches;
}

function procedures(query: string, enabled: boolean) {
  if (!enabled) return [];
  try {
    const bundled = SkillsService.listSkills().filter(skill => skill.slug.startsWith('makinari-') && identifier.test(skill.slug));
    const matches = searchSkillsByKeywords(bundled, query).slice(0, 3).map(skill => skill.slug);
    const guide = bundled.find(skill => skill.slug === 'makinari-platform');
    return [...new Set([...matches, ...(guide ? [guide.slug] : [])])];
  } catch {
    // A missing optional skill bundle must not disable tool discovery.
    return [];
  }
}

/** Candidates have already passed the router's native host and screen filters.
 * Free text is for local ranking only. No task text, tool descriptions or private
 * skill bodies are interpolated into the model's capability description. */
function capabilityIndex(candidates: Candidate[], access: ToolScreenAccess, options: Options, skills: boolean) {
  const literal = terms((options.query ?? '').slice(0, 1600));
  const words = intentTerms(options.query ?? '');
  const blocked = new Set(access.isAdmin ? [] : access.blockedScreens);
  const hidden = new Set(apps.filter(({ app }) => app.screens.some(screen => blocked.has(screen))).map(({ app }) => app.key));
  const visible = apps.filter(({ app }) => !hidden.has(app.key));
  const matches = visible.map(({ app, names, related, questions }) => ({ app,
    score: options.screen ? Number(app.key === options.screen) * 20 :
      score(words, names) * 8 + score(words, related) * 2 + score(words, questions),
  })).filter(row => row.score > 0).sort((a, b) => b.score - a.score).slice(0, 5);
  const ranked = candidates.filter(tool => tool.name !== 'use_composio_tools' && identifier.test(tool.name)).map(tool => {
    const screens = relevantScreensForTool(tool.name).filter(key => !blocked.has(key) && !hidden.has(key));
    const relevance = matches.find(row => screens.includes(row.app.key))?.score ?? 0;
    const actions = tool.actions ?? [];
    const description = terms(tool.description);
    // Direct matches in a new tool must outrank an indirect screen association.
    const weight = Math.min(relevance, 8) + 8 * score(words, terms(tool.name)) + score(words, description) +
      4 * score(literal, description) + 5 * score(words, terms(actions.join(' ')));
    return { name: tool.name, category: tool.category, screens, weight, actions };
  }).filter(tool => !options.screen || tool.screens.includes(options.screen))
    .sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name));
  const selected = ranked.filter(tool => tool.weight > 0);
  // Count shared operations, discounting very broad tools like catalog lookup.
  const related = new Map<string, number>();
  for (const { screens } of selected.slice(0, 10)) {
    for (const key of screens) related.set(key, (related.get(key) ?? 0) + 1 / screens.length);
  }
  const top = matches.map(row => row.app);
  const adjacent = visible.map(row => row.app).filter(app => !top.includes(app) && related.has(app.key))
    .sort((a, b) => related.get(b.key)! - related.get(a.key)!);
  const hints = procedures([...words, ...top.slice(0, 2).map(app => app.title),
    ...selected.slice(0, 3).map(tool => tool.name.replaceAll('_', ' '))].join(' '), skills);
  return { visible, top, adjacent, ranked, selected, hints };
}

export function platformOverview(tools: Candidate[], context: PlatformContext) {
  if (!context.access) return '';
  const { visible, top, ranked, selected, hints } = capabilityIndex(tools, context.access, { query: context.intent }, context.skills);
  const grouped = new Map<string, string[]>();
  for (const { app } of visible) {
    const keys = grouped.get(app.area) ?? [];
    keys.push(app.key);
    grouped.set(app.area, keys);
  }
  const lines = [
    '# MAKINARI.md — native discovery hints, not grants or an exhaustive list.',
    'Use explore with screen (exact key) or query (business goal). Use list/search beyond suggestions, including bound resources. UI topics do not imply callable operations.',
    top.length && `Suggested screens: ${top.map(app => app.key).join(', ')}`,
    selected.length && `Candidate tools: ${selected.slice(0, 10).map(tool => tool.name).join(', ')}`,
    hints.length && `Optional skill_lookup guides: ${hints.join(', ')}`,
    `Native categories: ${[...new Set(ranked.map(tool => tool.category))].sort().join(', ')}`,
    ...Array.from(grouped, ([area, keys]) => `${area}: ${keys.join(', ')}`),
  ].filter(Boolean);
  return lines.reduce<string>((text, line) => text.length + String(line).length < 2600 ? `${text}\n${line}` : text, '');
}

export function explorePlatform(tools: Candidate[], access: ToolScreenAccess, options: Options, skills: boolean) {
  const { top, adjacent, selected, hints } = capabilityIndex(tools, access, options, skills);
  const topic = (app: App) => ({ screen: app.key, title: app.title, area: app.area, groups: app.groups.slice(0, 6),
    questions: app.faq.slice(0, 4).map(item => item.question),
    ...(options.screen && { uiGuidance: app.faq.slice(0, 4) }) });
  return { success: true, apps: top.map(topic), relatedScreens: adjacent.slice(0, 10).map(app => app.key),
    tools: selected.slice(0, 12).map(({ name, category, screens, actions }) => ({ name, category, screens,
      ...(actions.length > 0 && { actionHints: actions.slice(0, 12) }) })),
    moreTools: selected.length > 12, suggestedSkills: hints,
    hint: 'Native suggestions only. UI topics are not operations. Use list/search for other or bound tools, describe missing schemas, and verify results. No match is not proof of absence.' };
}