// Do not retain reusable attribution references in session or event URLs.
export function withoutAttributionRef(value: string): string {
  try {
    const url = new URL(value);
    if (!url.searchParams.has('mk_ref')) return value;
    url.searchParams.delete('mk_ref');
    return url.href;
  } catch {
    return value;
  }
}