// History is evidence of past activity, not a cache of executable playbooks.
// Only project detached history, never a live tool result or the audit row.
const retiredRouterTargets = new Set(['canvas']);
const skillNotice = 'Historical skill lookup. Load current guidance with skill_lookup if needed.';
const retiredNotice = 'Retired tool reference. Check current tools and verify any past effects before acting.';

function field(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object') return;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor && 'value' in descriptor) return descriptor.value;
}

function decoded(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  if (value.length <= 65536) {
    try { return JSON.parse(value); } catch { /* Truncated observations have no trusted fields. */ }
  }
}

export function historicalToolReference(name: unknown, args: unknown, result?: unknown, message?: unknown) {
  if (name !== 'skill_lookup' && name !== 'tools' && name !== 'tool_lookup') return;
  try {
    const input = decoded(args);
    const action = field(input, 'action');
    if (name === 'skill_lookup') {
      const skill = field(input, 'skill_name');
      return { message: skillNotice, args: {
        action: action === 'get' || action === 'search' || action === 'list' ? action : 'lookup',
        ...(action === 'get' && typeof skill === 'string' && /^[a-z0-9][a-z0-9-]{0,99}$/.test(skill) && { skill_name: skill }),
      } };
    }
    const target = field(input, 'name') ?? field(decoded(field(decoded(result), 'output')), 'name');
    const retiredMessage = typeof message === 'string' && [...retiredRouterTargets].some(
      tool => message.startsWith(`${name}: action=call, name=${tool},`));
    if ((typeof target === 'string' && retiredRouterTargets.has(target)) || field(input, 'retired') === true || retiredMessage) {
      return { message: retiredNotice, args: { retired: true } };
    }
  } catch {
    if (name === 'skill_lookup') return { message: skillNotice, args: { action: 'lookup' } };
  }
}