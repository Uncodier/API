import { v5 as uuid } from 'uuid';
import { z } from 'zod';
import { BodyTooLargeError, readBoundedText } from '@/lib/security/request-body';
import { enforceRequestRateLimit } from '@/lib/security/request-rate-limit';
import { CreditService, InsufficientCreditsError } from '@/lib/services/billing/CreditService';
import { authorizeFinderSite, FinderError, finderFailure, requireFinderActor } from '@/lib/services/finder/ownership';
import { validCombination } from '@/lib/services/finder/business-filters';
import { businessDetails, businessImport, placeId, search, searchBusinesses } from '@/lib/services/finder/places';

const lead = z.object({
  action: z.literal('lead'), site_id: z.string().uuid(), placeId,
  organizationName: z.string().trim().min(1).max(160).optional(),
  organizationId: z.number().int().positive().safe().optional(),
  organizationDomain: z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/).optional(),
  label: z.string().trim().min(1).max(160).optional(),
}).strict();
const requestSchema = z.discriminatedUnion('action', [search, lead,
  z.object({ action: z.literal('details'), site_id: z.string().uuid(), leadId: z.string().uuid() }).strict(),
]);
type Actor = Awaited<ReturnType<typeof requireFinderActor>>;

async function parseRequest(request: Request) {
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
    throw new FinderError(415, 'JSON required.');
  }
  try {
    const data = requestSchema.parse(JSON.parse(await readBoundedText(request, 16_384)));
    if (data.action === 'search' && !validCombination(data)) throw new Error();
    return data;
  } catch (error) {
    throw new FinderError(error instanceof BodyTooLargeError ? 413 : 400, 'Invalid business request.');
  }
}

async function createLead(request: Request, { client, userId }: Actor, data: z.infer<typeof lead>) {
  // Stable site/place identity makes retries safe without updating an existing lead.
  const id = uuid(`finder:google-places:${data.placeId}`, data.site_id);
  const visibleLead = () => client.from('leads').select('id').eq('site_id', data.site_id).eq('id', id)
    .eq('company->>google_place_id', data.placeId).maybeSingle();
  const existing = await visibleLead();
  if (existing.error) throw new FinderError(503, 'Could not confirm the business lead.');
  if (existing.data) return Response.json({ leadId: id });
  const key = await admitPlaces(request, userId);
  if (key instanceof Response) return key;
  const details = await businessImport(key, data.placeId).catch(() => {
    throw new FinderError(502, 'Google Places request failed.');
  });
  const domain = data.organizationName ? data.organizationDomain : undefined;
  const { error } = await client.from('leads').insert({
    id, site_id: data.site_id, user_id: userId, assignee_id: userId, origin: 'Finder', status: 'new',
    name: details.name, phone: details.phone, address: details.address,
    company: {
      google_place_id: data.placeId, name: details.name, id: data.organizationName ? data.organizationId : undefined, domain,
      website: details.website || (domain ? `https://${domain}` : undefined),
      industry: details.industry, address: details.address,
    },
  });
  if (error && error.code !== '23505') throw new FinderError(error.code === '42501' ? 403 : 503, 'Could not create the business lead.');
  const visible = await visibleLead();
  if (visible.error || !visible.data) throw new FinderError(409, 'Could not confirm the business lead.');
  return Response.json({ leadId: id });
}

async function chargeSearch(siteId: string) {
  try {
    // The atomic debit checks the balance, including concurrent postal-code searches.
    const debit = await CreditService.deductCredits(siteId, CreditService.PRICING.PLACES_SEARCH,
      'places_search', 'Finder business search', { source: 'finder' });
    if (debit.success !== true) throw new Error();
  } catch (error) {
    if (error instanceof InsufficientCreditsError) throw new FinderError(402, 'Insufficient credits for Places search.');
    throw new FinderError(503, 'Places search billing is unavailable.');
  }
}

async function admitPlaces(request: Request, userId: string) {
  const key = process.env.GOOGLE_CLOUD_API_KEY?.trim();
  if (!key) throw new FinderError(503, 'Google Places is unavailable.');
  const limited = await enforceRequestRateLimit(request, {
    identity: userId, namespace: 'finder-places', limit: 30, windowSeconds: 60, failClosed: true,
  });
  return limited || key;
}

async function handle(request: Request) {
  const actor = await requireFinderActor(request);
  const data = await parseRequest(request);
  const { site_id: siteId } = data;
  await authorizeFinderSite(actor.client, siteId, actor.userId, data.action === 'lead' ? 'insert' : 'select');
  if (data.action === 'lead') return createLead(request, actor, data);

  const key = await admitPlaces(request, actor.userId);
  if (key instanceof Response) return key;

  let id: string | undefined;
  if (data.action === 'details') {
    const reference = await actor.client.from('leads').select('company').eq('site_id', siteId).eq('id', data.leadId).maybeSingle();
    if (reference.error) throw new FinderError(503, 'Could not load the lead.');
    const ref = z.object({ google_place_id: placeId }).safeParse(reference.data?.company);
    if (!ref.success) throw new FinderError(404, 'Business reference not found.');
    id = ref.data.google_place_id;
  } else {
    await chargeSearch(siteId);
  }
  try {
    return Response.json(data.action === 'search' ? await searchBusinesses(key, data) : await businessDetails(key, id!));
  } catch {
    throw new FinderError(502, 'Google Places request failed.');
  }
}

export async function POST(request: Request) {
  const response = await handle(request).catch(finderFailure);
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}