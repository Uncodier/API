import type { SitePromptInfo } from './site-context';

const BRAND_SECTIONS = [
  ['Brand Pyramid', 'brand_pyramid', [
    ['brand_essence', 'Brand Essence'], ['brand_personality', 'Brand Personality'],
    ['brand_benefits', 'Brand Benefits'], ['brand_attributes', 'Brand Attributes'],
    ['brand_values', 'Brand Values'], ['brand_promise', 'Brand Promise'],
  ]],
  ['Brand Archetype', null, [['brand_archetype', '']]],
  ['Voice and Tone', 'voice_and_tone', [
    ['communication_style', 'Communication Style'], ['personality_traits', 'Personality Traits', 'list'],
    ['forbidden_words', 'Forbidden Words', 'list'], ['preferred_phrases', 'Preferred Phrases', 'list'],
  ]],
  ['Brand Guidelines', 'brand_guidelines', [
    ['do_list', 'Do', 'list'], ['dont_list', "Don't", 'list'], ['emotions_to_evoke', 'Emotions to Evoke', 'list'],
  ]],
  ['Color Palette', 'color_palette', [
    ['primary_color', 'Primary Color'], ['secondary_color', 'Secondary Color'], ['accent_color', 'Accent Color'],
    ['success_color', 'Success Color'], ['warning_color', 'Warning Color'], ['error_color', 'Error Color'],
    ['background_color', 'Background Color'], ['surface_color', 'Surface Color'],
  ]],
  ['Typography', 'typography', [
    ['primary_font', 'Primary Font'], ['secondary_font', 'Secondary Font'], ['font_size_scale', 'Font Size Scale'],
  ]],
] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

const SITE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const WEBP_FILENAME = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.webp$/;
const MAX_ARTWORK = 4;

function storageOrigin(): string | undefined {
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() || process.env.SUPABASE_URL?.trim();
  if (!base) return;
  try {
    const url = new URL(base);
    if (url.pathname !== '/' || url.username || url.password || url.search || url.hash) return;
    const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol === 'https:' || localHttp) return url.origin;
  } catch {
    return undefined;
  }
}

function visualReferences(value: unknown, { settings, site }: SitePromptInfo): string {
  const refs = asRecord(value);
  const siteId = settings?.site_id ?? site?.id;
  if (!refs || typeof siteId !== 'string' || siteId.length !== 36 || !SITE_UUID.test(siteId)) return '';
  if (site?.id != null && site.id !== siteId) return '';
  const origin = storageOrigin();
  if (!origin) return '';

  const prefix = `${origin}/storage/v1/object/public/assets/brand-references/${siteId.toLowerCase()}/`;
  const lines: string[] = [];
  function add(label: string, filename: unknown) {
    if (typeof filename === 'string' && filename.length === 41 && WEBP_FILENAME.test(filename)) lines.push(`${label}: ${prefix}${filename}`);
  }
  add('Logo', refs.logo);
  add('Icon', refs.icon);
  if (Array.isArray(refs.artwork)) {
    refs.artwork.slice(0, MAX_ARTWORK).forEach((filename, index) => add(`Artwork ${index + 1}`, filename));
  }
  return lines.length ? `### Visual References\n${lines.join('\n')}` : '';
}

export function formatBrandIdentity(siteInfo: SitePromptInfo): string {
  const value = siteInfo.settings?.branding;
  let branding: Record<string, unknown> | undefined;
  try {
    branding = asRecord(typeof value === 'string' ? JSON.parse(value) : value);
  } catch {
    return '';
  }
  if (!branding) return '';

  const sections: string[] = [];
  for (const [heading, group, fields] of BRAND_SECTIONS) {
    const legacy = group ? asRecord(branding[group]) : undefined;
    const lines: string[] = [];
    for (const [key, label, kind] of fields) {
      // Current settings are flat. An explicit empty value also overrides legacy data.
      const field = Object.hasOwn(branding, key) ? branding[key] : legacy?.[key];
      const text = kind === 'list'
        ? (Array.isArray(field) ? field.map(asText).filter(Boolean).join(', ') : '')
        : asText(field);
      if (text) lines.push(label ? `${label}: ${text}` : text);
    }
    if (lines.length) sections.push(`### ${heading}\n${lines.join('\n')}`);
  }

  const references = visualReferences(branding.visual_references, siteInfo);
  if (references) sections.push(references);
  return sections.length ? `\n## Brand Identity\n${sections.join('\n\n')}\n\n` : '';
}