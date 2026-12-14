import { BackgroundBuilder } from '../BackgroundBuilder';

function buildPrompt(branding: unknown): string {
  return BackgroundBuilder.buildAgentPrompt('agent-id', 'Test Agent', 'Help customers', [], undefined, undefined, undefined, {
    site: null,
    settings: { branding },
    copywriting: [{ status: 'approved', copy_type: 'email', title: 'Welcome', content: 'Welcome to our shop.' }],
  });
}

describe('agent branding context', () => {
  it('includes flat branding saved by Context alongside approved copywriting', () => {
    const prompt = buildPrompt({
      brand_essence: 'Care made simple', brand_personality: 'Practical', brand_benefits: 'Less waiting',
      brand_attributes: 'Clear estimates', brand_values: 'Honesty', brand_promise: 'No surprises', brand_archetype: 'caregiver',
      communication_style: 'friendly', personality_traits: ['Calm', 'Clear'],
      forbidden_words: ['guaranteed'], preferred_phrases: ['Happy to help'],
      do_list: ['Explain next steps'], dont_list: ['Guess'], emotions_to_evoke: ['Trust'],
      primary_color: '#112233', secondary_color: '#223344', accent_color: '#333333', success_color: '#123456',
      warning_color: '#234567', error_color: '#345678', background_color: '#ffffff', surface_color: '#f8fafc',
      primary_font: 'Inter', secondary_font: 'Georgia', font_size_scale: 'medium',
    });

    for (const line of [
      '## Copywriting Content', 'Content: Welcome to our shop.', '## Brand Identity', 'Brand Essence: Care made simple',
      'Brand Personality: Practical', 'Brand Benefits: Less waiting', 'Brand Attributes: Clear estimates', 'Brand Values: Honesty',
      'Brand Promise: No surprises', '### Brand Archetype\ncaregiver', 'Communication Style: friendly', 'Personality Traits: Calm, Clear',
      'Forbidden Words: guaranteed', 'Preferred Phrases: Happy to help', 'Do: Explain next steps', "Don't: Guess", 'Emotions to Evoke: Trust',
      'Primary Color: #112233', 'Secondary Color: #223344', 'Accent Color: #333333', 'Success Color: #123456', 'Warning Color: #234567',
      'Error Color: #345678', 'Background Color: #ffffff', 'Surface Color: #f8fafc', 'Primary Font: Inter', 'Secondary Font: Georgia',
      'Font Size Scale: medium',
    ]) expect(prompt).toContain(line);
  });

  it.each([false, true])('supports the legacy nested format (stored as JSON string: %s)', (serialized) => {
    const branding = {
      brand_pyramid: { brand_promise: 'Be transparent' },
      voice_and_tone: { communication_style: 'formal', preferred_phrases: ['Thank you'] },
      brand_guidelines: { dont_list: ['Overpromise'] },
      color_palette: { primary_color: '#112233' },
      typography: { primary_font: 'Inter' },
    };
    const prompt = buildPrompt(serialized ? JSON.stringify(branding) : branding);
    expect(prompt).toContain('Brand Promise: Be transparent');
    expect(prompt).toContain('Communication Style: formal');
    expect(prompt).toContain('Preferred Phrases: Thank you');
    expect(prompt).toContain("Don't: Overpromise");
    expect(prompt).toContain('Primary Color: #112233');
    expect(prompt).toContain('Primary Font: Inter');
  });

  it('prefers explicitly saved flat fields and only uses nested fields when the flat field is absent', () => {
    const prompt = buildPrompt({
      brand_promise: '', preferred_phrases: [], communication_style: 'professional',
      brand_pyramid: { brand_promise: 'Stale promise', brand_essence: 'Existing essence' },
      voice_and_tone: { preferred_phrases: ['Stale phrase'], communication_style: 'playful', forbidden_words: ['unlimited'] },
    });
    expect(prompt).toContain('Brand Essence: Existing essence');
    expect(prompt).toContain('Forbidden Words: unlimited');
    expect(prompt).toContain('Communication Style: professional');
    expect(prompt).not.toMatch(/Stale promise|Stale phrase|Communication Style: playful/);
    expect(prompt.match(/Communication Style:/g)).toHaveLength(1);
  });

  it('omits empty or malformed field values while keeping the rest of the prompt', () => {
    const prompt = buildPrompt({ brand_promise: '   ', communication_style: {}, preferred_phrases: ['', 123, ' Welcome '] });
    expect(prompt).toContain('Preferred Phrases: Welcome\n');
    expect(prompt).toContain('## Copywriting Content');
    expect(prompt).not.toMatch(/Brand Promise:|Communication Style:|\[object Object\]/);
  });

  it.each([{}, null, '{invalid-brand-json', 'null'])('leaves out branding when no valid fields are available (%p)', (branding) => {
    const prompt = buildPrompt(branding);
    expect(prompt).not.toMatch(/Brand Identity|invalid-brand-json/);
    expect(prompt).toContain('## Copywriting Content');
  });
});
describe('brand reference URL boundary', () => {
  const siteId = 'fbf95410-fc66-4fc2-890b-a352fdcc4683';
  const file = 'd9dcf918-60ec-4e58-8ab2-f934ce751c35.webp';
  const oldEnv = process.env;
  beforeEach(() => {
    process.env = { ...oldEnv, NEXT_PUBLIC_SUPABASE_URL: 'https://storage.example.test' };
    delete process.env.SUPABASE_URL;
  });
  afterEach(() => { process.env = oldEnv; });

  function render(refs: unknown, settingsId: unknown = null, id: unknown = siteId) {
    return BackgroundBuilder.buildAgentPrompt('agent', 'Assistant', '', [], undefined, undefined, undefined, {
      site: { id }, settings: { site_id: settingsId, branding: { brand_values: 'Trust', site_id: siteId, visual_references: refs } },
    });
  }

  it('uses sites.id and the configured server URL fallback, never a host supplied by branding', () => {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    process.env.SUPABASE_URL = 'http://127.0.0.1:54321';
    const prompt = render({ logo: file, url: 'https://wrong.example.test', artwork: file, icon: { filename: file } });
    expect(prompt).toContain(`Logo: http://127.0.0.1:54321/storage/v1/object/public/assets/brand-references/${siteId}/${file}`);
    expect(prompt).not.toMatch(/wrong.example|Artwork|Icon:/);
  });

  it.each([null, [], file, {}, { logo: '', icon: null, artwork: [] }])('omits an empty/malformed block: %j', refs => {
    expect(render(refs)).not.toContain('Visual References');
  });

  it.each([
    `https://elsewhere.example.test/${file}`, `//elsewhere.example.test/${file}`, `${siteId}/${file}`,
    `../${file}`, `%2f${file}`, `${file}?size=1`, `${file}#logo`, `${file}\n`, ` ${file}`,
    file.toUpperCase(), file.replace('.webp', '.png'), file.replace('-4e58', '-3e58'), file.replace('-8ab2', '-7ab2'),
  ])('never interprets or repairs an invalid stored filename: %j', invalid => {
    const validSibling = file.replace('d9dc', '1234');
    const prompt = render({ logo: invalid, icon: invalid, artwork: [null, invalid, validSibling, invalid, file] });
    expect(prompt.split('\n').filter(line => line.includes('/brand-references/'))).toEqual([
      `Artwork 3: https://storage.example.test/storage/v1/object/public/assets/brand-references/${siteId}/${validSibling}`,
    ]);
    expect(prompt).not.toContain(invalid);
  });

  it.each([[null, null], [null, '../another'], [siteId + '\n', null], [siteId, 'afe63b03-2c01-4fa8-96f4-78824fdc9780']])(
    'requires consistent DB scope (%s, %s)', (settingsId, id) => {
      const prompt = render({ logo: file, site_id: siteId }, settingsId, id);
      expect(prompt).not.toContain('Visual References');
      expect(prompt).toContain('Brand Values: Trust');
    });

  it.each(['', 'not a URL', 'ftp://storage.example.test', 'http://storage.example.test', 'https://storage.example.test/path',
    'https://storage.example.test/?a=1', 'https://storage.example.test/#frag'])('omits refs for unusable config %j', origin => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = origin;
    expect(render({ logo: file })).not.toContain('Visual References');
  });
});
