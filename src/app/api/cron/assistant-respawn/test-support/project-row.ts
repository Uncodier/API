/** Return PostgREST's flat alias keys, not the backing JSON document. */
export function projectRow(columns: string, row: Record<string, unknown>) {
  return Object.fromEntries(columns.replace(/\s/g, '').split(',').map(field => {
    const [alias, path = alias] = field.split(':');
    const value = path.split(/->>?/).reduce<unknown>((current, key) =>
      (current as Record<string, unknown> | undefined)?.[key], row);
    return [alias, value == null ? null : path.includes('->>') ? String(value) : value];
  }));
}
