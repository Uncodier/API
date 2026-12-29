import { randomBytes } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { POST } from '@/app/api/finder/businesses/route';
import { enforceRequestRateLimit } from '@/lib/security/request-rate-limit';
import { CreditService, InsufficientCreditsError } from '@/lib/services/billing/CreditService';

jest.mock('@supabase/supabase-js', () => ({ createClient: jest.fn() }));
jest.mock('@/lib/security/request-rate-limit', () => ({ enforceRequestRateLimit: jest.fn() }));
jest.mock('@/lib/services/billing/CreditService', () => ({
  CreditService: { PRICING: { PLACES_SEARCH: 0.1 }, deductCredits: jest.fn() },
  InsufficientCreditsError: jest.requireActual('@/lib/services/billing/credit-exhaustion-message').InsufficientCreditsError,
}));

const key = process.env.GOOGLE_CLOUD_API_KEY;
const token = randomBytes(32).toString('hex');
const actor = '33333333-3333-4333-8333-333333333333';
const getUser = jest.fn();
const rpc = jest.fn();
const sites = { select: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(), maybeSingle: jest.fn() };
const originalFetch = global.fetch;
const site = '11111111-1111-4111-8111-111111111111'
const leadId = '22222222-2222-4222-8222-222222222222'
const leads = { insert: jest.fn(), select: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(), maybeSingle: jest.fn() }
const from = jest.fn((table: string) => table === 'sites' ? sites : leads)
const search = { action: 'search', query: 'Bakeries', location: 'London', pageToken: 'page2' }
const lead = { action: 'lead', placeId: 'ChIJ_test' }
const place = { id: lead.placeId, displayName: { text: 'Bakery 42' }, internationalPhoneNumber: '+44 2000',
  websiteUri: 'javascript:void(0)', attributions: [{ provider: 'Additional source', providerUri: 'https://example.org/' }] }

function send(payload: object, headers: Record<string, string> = { authorization: `Bearer ${token}` }) {
  return POST(new Request('https://api.example.test/api/finder/businesses', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ site_id: site, ...payload }),
  }));
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GOOGLE_CLOUD_API_KEY = randomBytes(32).toString('hex');
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://auth.example.test';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = randomBytes(32).toString('hex');
  (createClient as jest.Mock).mockReturnValue({ auth: { getUser }, from, rpc });
  getUser.mockResolvedValue({ data: { user: { id: actor, role: 'authenticated' } } });
  sites.maybeSingle.mockResolvedValue({ data: { id: site } });
  rpc.mockImplementation(async name => ({ data: !name.includes('restrictions') }));
  (enforceRequestRateLimit as jest.Mock).mockResolvedValue(null);
  (CreditService.deductCredits as jest.Mock).mockResolvedValue({ success: true });
  global.fetch = jest.fn(async () => Response.json({ places: [place], nextPageToken: 'more' }));
  leads.insert.mockResolvedValue({ error: null });
  leads.maybeSingle.mockResolvedValue({ data: { id: leadId }, error: null });
});

afterAll(() => {
  global.fetch = originalFetch;
  if (key === undefined) delete process.env.GOOGLE_CLOUD_API_KEY;
  else process.env.GOOGLE_CLOUD_API_KEY = key;
});

it('requires a verified user, not internal headers or a service key', async () => {
  for (const headers of [{}, { 'x-auth-user-id': actor }, { 'x-api-key': token, authorization: `Bearer ${token}` }]) {
    expect((await send(search, headers as Record<string, string>)).status).toBe(401);
  }
  expect(from).not.toHaveBeenCalled();
  expect(CreditService.deductCredits).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('denies invisible sites, restricted locations and unauthorized actions before any side effects', async () => {
  for (const body of [search, lead, { action: 'details', leadId }]) {
    sites.maybeSingle.mockResolvedValueOnce({ data: null });
    expect((await send(body)).status).toBe(404);
    for (const guard of ['finder_list_row_access', 'current_user_has_site_location_restrictions', 'current_user_has_location_restrictions', 'user_can']) {
      rpc.mockImplementation(async name => ({ data: name === guard ? null : !name.includes('restrictions') }));
      expect((await send(body)).status).toBe(403);
    }
    expect(rpc).toHaveBeenCalledWith('user_can', { p_site_id: site, p_command: body.action === 'lead' ? 'insert' : 'select' });
  }
  expect(leads.insert).not.toHaveBeenCalled();
  expect(CreditService.deductCredits).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('only admits a metered search after a confirmed debit', async () => {
  (CreditService.deductCredits as jest.Mock).mockResolvedValueOnce({ success: false }).mockRejectedValueOnce(new InsufficientCreditsError('private'));
  expect((await send(search)).status).toBe(503);
  expect((await send(search)).status).toBe(402);
  expect(fetch).not.toHaveBeenCalled();
  expect(CreditService.deductCredits).toHaveBeenCalledWith(site, 0.1, 'places_search', 'Finder business search', { source: 'finder' });
});

it('bounds requests and rejects extra Google or ownership fields', async () => {
  expect((await send({ ...search, query: 'a'.repeat(17_000) })).status).toBe(413)
  for (const invalid of [{ ...search, query: ' ' }, { ...search, url: 'https://example.org' },
    { ...lead, user_id: 'other' }, { ...lead, placeId: '../path' }, { ...lead, phone: '123' }]) {
    expect((await send(invalid)).status).toBe(400)
  }
  expect(fetch).not.toHaveBeenCalled()
  expect(from).not.toHaveBeenCalled()
})

it('uses a fixed endpoint, token, field mask and safe projection with attribution', async () => {
  const response = await send(search)
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toContain('no-store')
  expect(await response.json()).toEqual({ businesses: [{ name: 'Bakery 42', id: lead.placeId, phone: '+44 2000',
    attributions: [{ name: 'Additional source', url: 'https://example.org/' }] }], nextPageToken: 'more' })
  const [target, options] = (fetch as jest.Mock).mock.calls[0]
  expect(options.headers['X-Goog-Api-Key']).toBe(process.env.GOOGLE_CLOUD_API_KEY)
  expect(CreditService.deductCredits).toHaveBeenCalledTimes(1)
  expect(target).toBe('https://places.googleapis.com/v1/places:searchText')
  expect(options.headers['X-Goog-FieldMask']).toContain('places.websiteUri')
  expect(options.redirect).toBe('error')
  expect(JSON.parse(options.body)).toEqual({ textQuery: 'Bakeries, London', languageCode: 'en', pageToken: 'page2', pageSize: 10 })
  expect(from).toHaveBeenCalledWith('sites')
})

it('maps advanced filters to Places and associates travel data with its matching result', async () => {
  const center = { latitude: 19, longitude: -99 }
  const routing = { origin: center, travelMode: 'DRIVE', routeModifiers: { avoidTolls: true }, routingPreference: 'TRAFFIC_AWARE' }
  ;(fetch as jest.Mock).mockResolvedValueOnce(Response.json({ places: [{ ...place, postalAddress: { postalCode: '01000' },
    priceLevel: 'PRICE_LEVEL_INEXPENSIVE', currentOpeningHours: { openNow: true } }],
    routingSummaries: [{ legs: [{ distanceMeters: 4200, duration: '610s' }] }] }))
  const response = await send({ ...search, location: 'CDMX', regionCode: 'MX', postalCode: '01000', language: 'es-419',
    includedType: 'bakery', openNow: true, minRating: 4.5, strictTypeFiltering: true, pageSize: 20,
    priceLevels: ['PRICE_LEVEL_INEXPENSIVE', 'PRICE_LEVEL_MODERATE'], rankPreference: 'DISTANCE',
    includeFutureOpeningBusinesses: true, includePureServiceAreaBusinesses: true,
    area: { mode: 'circle', center, radius: 5000 }, routing, polyline: 'abcd',
    minimumChargingRateKw: 40, connectorTypes: ['NACS'] })
  expect(response.status).toBe(200)
  const options = (fetch as jest.Mock).mock.calls[0][1]
  expect(options.headers['X-Goog-FieldMask']).toContain('routingSummaries')
  expect(JSON.parse(options.body)).toEqual({ textQuery: 'Bakeries, CDMX, 01000', regionCode: 'MX', languageCode: 'es-419',
    includedType: 'bakery', openNow: true, minRating: 4.5, strictTypeFiltering: true, pageSize: 20, pageToken: 'page2',
    priceLevels: ['PRICE_LEVEL_INEXPENSIVE', 'PRICE_LEVEL_MODERATE'], rankPreference: 'DISTANCE',
    includeFutureOpeningBusinesses: true, includePureServiceAreaBusinesses: true,
    locationBias: { circle: { center, radius: 5000 } }, routingParameters: routing,
    searchAlongRouteParameters: { polyline: { encodedPolyline: 'abcd' } },
    evOptions: { minimumChargingRateKw: 40, connectorTypes: ['EV_CONNECTOR_TYPE_NACS'] } })
  expect((await response.json()).businesses[0]).toMatchObject({ price: '$', openNow: true, postalCode: '01000',
    route: { distance: 4.2, minutes: 11 } })
})

it('rejects invalid filters before spending any quota', async () => {
  for (const fields of [{ pageSize: 21 }, { minRating: 4.1 }, { priceLevels: ['PRICE_LEVEL_FREE'] },
    { includedType: 'bogus' }, { strictTypeFiltering: true }, { postalCode: '***' }, { regionCode: 'ZZ' },
    { area: { mode: 'circle', radius: 50001, center: { latitude: 0, longitude: 0 } } },
    { routing: { travelMode: 'DRIVE' } }, { routing: { travelMode: 'WALK', origin: { latitude: 0, longitude: 0 }, routeModifiers: { avoidTolls: true } } },
    { area: { mode: 'restrict', rectangle: { low: { latitude: 10, longitude: 20 }, high: { latitude: 1, longitude: 30 } } } }]) {
    expect((await send({ ...search, ...fields })).status).toBe(400)
  }
  expect(fetch).not.toHaveBeenCalled()
  expect(enforceRequestRateLimit).not.toHaveBeenCalled()
})

it('fails closed without configuration or request admission', async () => {
  ;(enforceRequestRateLimit as jest.Mock).mockResolvedValue(Response.json({}, { status: 429 }))
  expect((await send(search)).status).toBe(429)
  delete process.env.GOOGLE_CLOUD_API_KEY
  expect((await send(search)).status).toBe(503)
  expect(CreditService.deductCredits).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it('distinguishes empty results from provider failures without leaking response data', async () => {
  ;(fetch as jest.Mock).mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({ error: 'private' }, { status: 403 }))
  expect(await (await send(search)).json()).toEqual({ businesses: [] })
  const response = await send(search)
  expect(response.status).toBe(502)
  expect(await response.text()).not.toContain('private')
})

it('deduplicates business leads per site and returns only visible IDs', async () => {
  leads.maybeSingle.mockResolvedValueOnce({ data: null }).mockResolvedValueOnce({ data: null })
  ;(fetch as jest.Mock).mockImplementation(async () => Response.json(place))
  leads.insert.mockResolvedValueOnce({ error: null }).mockResolvedValueOnce({ error: { code: '23505' } })
  const [a, b] = await Promise.all([send(lead), send(lead)])
  const row = leads.insert.mock.calls[0][0]
  expect(leads.insert.mock.calls[1][0]).toEqual(row)
  expect(row).toMatchObject({ site_id: site, user_id: actor, assignee_id: actor, company: { google_place_id: lead.placeId }, status: 'new' })
  expect(await a.json()).toEqual({ leadId: row.id })
  expect(await b.json()).toEqual({ leadId: row.id })
  leads.maybeSingle.mockResolvedValueOnce({ data: null }).mockResolvedValueOnce({ data: null })
  leads.insert.mockResolvedValueOnce({ error: { code: '23505' } })
  expect((await send(lead)).status).toBe(409)
  leads.maybeSingle.mockResolvedValueOnce({ data: null })
  expect((await send({ ...lead, site_id: leadId })).status).toBe(200)
  expect(leads.insert.mock.calls[3][0].id).not.toBe(row.id)
  for (const [saved] of leads.insert.mock.calls) {
    expect(saved).toMatchObject({ name: 'Bakery 42', phone: '+44 2000', company: { google_place_id: lead.placeId } })
  }
  expect(CreditService.deductCredits).not.toHaveBeenCalled()
  expect(fetch).toHaveBeenCalledTimes(4)
})

it('uses the verified branch name and keeps the directory identity and fallback domain', async () => {
  leads.maybeSingle.mockResolvedValueOnce({ data: null })
  ;(fetch as jest.Mock).mockResolvedValueOnce(Response.json(place))
  const body = { ...lead, organizationName: 'Bread Co', organizationId: 71, organizationDomain: 'bread.example' }
  expect((await send(body)).status).toBe(200)
  const row = leads.insert.mock.calls[0][0]
  expect(row.name).toBe('Bakery 42')
  expect(row.company).toEqual({ google_place_id: lead.placeId, id: 71, name: 'Bakery 42',
    domain: 'bread.example', website: 'https://bread.example' })
  expect(row.phone).toBe('+44 2000')
  for (const invalid of [{ organizationId: -1 }, { organizationDomain: 'https://bad.example/path' },
    { importDetails: true }, { address: { city: 'London' } }]) {
    expect((await send({ ...body, ...invalid })).status).toBe(400)
  }
  expect(leads.insert).toHaveBeenCalledTimes(1)
})

it('imports verified branch details into CRM fields by default and skips retries', async () => {
  leads.maybeSingle.mockResolvedValueOnce({ data: null })
  ;(fetch as jest.Mock).mockResolvedValueOnce(Response.json({ ...place, websiteUri: 'https://bread.example/shop',
    primaryTypeDisplayName: { text: 'Bakery' }, formattedAddress: '42 High Street, London, SW1, UK',
    postalAddress: { addressLines: ['42 High Street'], locality: 'London', administrativeArea: 'England',
      postalCode: 'SW1', regionCode: 'GB' } }))
  const body = { ...lead, organizationName: 'Bread Co', organizationId: 71 }
  expect((await send(body)).status).toBe(200)
  const row = leads.insert.mock.calls[0][0]
  const address = { street: '42 High Street', city: 'London', state: 'England', zipcode: 'SW1', country: 'GB' }
  expect(row).toMatchObject({ name: 'Bakery 42', phone: '+44 2000', address,
    company: { google_place_id: lead.placeId, id: 71, name: 'Bakery 42', website: 'https://bread.example/shop',
      industry: 'Bakery', address } })
  expect((fetch as jest.Mock).mock.calls[0][1].headers['X-Goog-FieldMask']).toContain('postalAddress.addressLines')
  expect(await (await send(body)).json()).toEqual({ leadId: row.id })
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(leads.insert).toHaveBeenCalledTimes(1)
  expect(CreditService.deductCredits).not.toHaveBeenCalled()
})

it('uses a national number and formatted address when structured data is missing and discards unsafe links', async () => {
  leads.maybeSingle.mockResolvedValueOnce({ data: null })
  ;(fetch as jest.Mock).mockResolvedValueOnce(Response.json({ ...place, internationalPhoneNumber: undefined,
    nationalPhoneNumber: '020 0000', formattedAddress: '42 Market Street, London' }))
  expect((await send({ ...lead, label: 'Bakeries · London' })).status).toBe(200)
  const row = leads.insert.mock.calls[0][0]
  expect(row.name).toBe('Bakery 42')
  expect(row.phone).toBe('020 0000')
  expect(row.address).toEqual({ street: '42 Market Street, London' })
  expect(row.company.website).toBeUndefined()
})

it('keeps failed imports retryable instead of inserting partial or mismatched data', async () => {
  leads.maybeSingle.mockResolvedValue({ data: null })
  ;(enforceRequestRateLimit as jest.Mock).mockResolvedValueOnce(new Response(null, { status: 429 }))
  expect((await send(lead)).status).toBe(429)
  expect(fetch).not.toHaveBeenCalled()
  ;(fetch as jest.Mock).mockResolvedValueOnce(Response.json({ ...place, id: 'wrong' }))
  expect((await send(lead)).status).toBe(502)
  delete process.env.GOOGLE_CLOUD_API_KEY
  expect((await send(lead)).status).toBe(503)
  expect(leads.insert).not.toHaveBeenCalled()
})

it('only fetches live details for a visible, same-site lead reference', async () => {
  const request = { action: 'details', leadId }
  expect((await send(request)).status).toBe(404)
  expect(fetch).not.toHaveBeenCalled()
  leads.maybeSingle.mockResolvedValueOnce({ data: { company: { google_place_id: lead.placeId } } })
  ;(fetch as jest.Mock).mockResolvedValueOnce(Response.json(place))
  expect((await send(request)).status).toBe(200)
  expect(leads.eq).toHaveBeenCalledWith('site_id', site)
  expect(leads.eq).toHaveBeenCalledWith('id', leadId)
  expect(CreditService.deductCredits).not.toHaveBeenCalled()
  expect(fetch).toHaveBeenCalledWith(`https://places.googleapis.com/v1/places/${lead.placeId}`, expect.objectContaining({ method: 'GET' }))
})
