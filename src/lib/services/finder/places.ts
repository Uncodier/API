import { z } from 'zod'
import { readResponseWithLimit } from '@/lib/security/limited-response'
import { filters, postalCode, priceLevels } from './business-filters'

export type Business = {
  id: string
  name: string
  address?: string
  category?: string
  phone?: string
  website?: string
  mapsUrl?: string
  rating?: number
  reviews?: number
  postalCode?: string
  price?: string
  openNow?: boolean
  openingSoon?: boolean
  serviceArea?: boolean
  route?: { distance: number; minutes: number; url?: string }
  attributions: { name: string; url?: string }[]
}

export type BusinessPage = { businesses: Business[]; nextPageToken?: string }

export function webLink(value?: string) {
  if (!value) return
  try {
    const url = new URL(value)
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href
  } catch { /* Ignore malformed provider links. */ }
}

const fields = ['id', 'displayName', 'formattedAddress', 'primaryTypeDisplayName', 'internationalPhoneNumber',
  'nationalPhoneNumber', 'websiteUri', 'googleMapsUri', 'rating', 'userRatingCount', 'attributions',
  'postalAddress.postalCode', 'priceLevel', 'currentOpeningHours.openNow', 'businessStatus', 'pureServiceAreaBusiness']
const text = z.object({ text: z.string().trim().min(1) })
export const placeId = z.string().regex(/^[a-zA-Z0-9_-]{1,512}$/)
const place = z.object({
  id: placeId, displayName: text, formattedAddress: z.string().optional(), primaryTypeDisplayName: text.optional(),
  internationalPhoneNumber: z.string().optional(), nationalPhoneNumber: z.string().optional(),
  websiteUri: z.string().optional(), googleMapsUri: z.string().optional(), rating: z.number().optional(),
  userRatingCount: z.number().int().nonnegative().optional(),
  postalAddress: z.object({ postalCode: z.string().optional() }).optional(), priceLevel: z.string().optional(),
  currentOpeningHours: z.object({ openNow: z.boolean().optional() }).optional(),
  businessStatus: z.string().optional(), pureServiceAreaBusiness: z.boolean().optional(),
  attributions: z.array(z.object({ provider: z.string().optional(), providerUri: z.string().optional() })).default([]),
}).transform((p): Business => ({
  id: p.id, name: p.displayName.text, address: p.formattedAddress, category: p.primaryTypeDisplayName?.text,
  phone: p.internationalPhoneNumber || p.nationalPhoneNumber, website: webLink(p.websiteUri),
  mapsUrl: webLink(p.googleMapsUri), rating: p.rating, reviews: p.userRatingCount,
  postalCode: p.postalAddress?.postalCode, openNow: p.currentOpeningHours?.openNow,
  openingSoon: p.businessStatus === 'FUTURE_OPENING' || undefined, serviceArea: p.pureServiceAreaBusiness,
  price: '$'.repeat(priceLevels.findIndex(level => level === p.priceLevel) + 1) || undefined,
  attributions: p.attributions.map(a => ({ name: a.provider || a.providerUri || 'Source', url: webLink(a.providerUri) })),
}))
const pageToken = z.string().min(1).max(4096)
const summary = z.object({ directionsUri: z.string().optional(), legs: z.array(z.object({
  distanceMeters: z.number().nonnegative().default(0), duration: z.string().regex(/^\d+(\.\d+)?s$/).default('0s'),
})).optional() })
const results = z.object({ places: z.array(place).max(20).default([]), nextPageToken: pageToken.optional(),
  routingSummaries: z.array(summary).max(20).optional() }).strict()
export const search = filters.extend({
  action: z.literal('search'), site_id: z.string().uuid(), postalCode: postalCode.optional(), pageToken: pageToken.optional(),
}).strict()

async function google(key: string, path: string, mask: string, body?: unknown) {
  const response = await fetch(`https://places.googleapis.com/v1/places${path}`, {
    method: body ? 'POST' : 'GET', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': mask },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
    await response.body?.cancel()
    throw new Error('Places request failed')
  }
  return JSON.parse((await readResponseWithLimit(response, 256_000)).toString('utf8')) as unknown
}

export async function searchBusinesses(key: string, input: z.infer<typeof search>): Promise<BusinessPage> {
  const { area, routing, polyline, minimumChargingRateKw, connectorTypes } = input
  const mask = [...fields.map(field => `places.${field}`), 'nextPageToken', ...(routing ? ['routingSummaries'] : [])].join(',')
  const bounds = area?.mode === 'circle' ? { circle: { center: area.center, radius: area.radius } }
    : area ? { rectangle: area.rectangle } : undefined
  const data = results.parse(await google(key, ':searchText', mask, {
    textQuery: [input.query, input.location, input.postalCode].filter(Boolean).join(', '), languageCode: input.language,
    pageSize: input.pageSize, pageToken: input.pageToken, regionCode: input.regionCode,
    rankPreference: input.rankPreference, includedType: input.includedType, strictTypeFiltering: input.strictTypeFiltering,
    openNow: input.openNow, minRating: input.minRating, priceLevels: input.priceLevels,
    includePureServiceAreaBusinesses: input.includePureServiceAreaBusinesses,
    includeFutureOpeningBusinesses: input.includeFutureOpeningBusinesses,
    ...(area?.mode === 'restrict' ? { locationRestriction: bounds } : { locationBias: bounds }),
    evOptions: minimumChargingRateKw !== undefined || connectorTypes ? {
      minimumChargingRateKw, connectorTypes: connectorTypes?.map(type => `EV_CONNECTOR_TYPE_${type}`),
    } : undefined,
    searchAlongRouteParameters: polyline ? { polyline: { encodedPolyline: polyline } } : undefined,
    routingParameters: routing,
  }))
  const businesses = data.places.map((business, index) => {
    const route = data.routingSummaries?.[index]
    if (!route?.legs?.length) return business
    const distance = route.legs.reduce((sum, leg) => sum + leg.distanceMeters, 0) / 1000
    const minutes = Math.ceil(route.legs.reduce((sum, leg) => sum + parseFloat(leg.duration), 0) / 60)
    return { ...business, route: { distance, minutes, url: webLink(route.directionsUri) } }
  })
  return { businesses, nextPageToken: data.nextPageToken }
}

export async function businessDetails(key: string, id: string) {
  const business = place.parse(await google(key, `/${placeId.parse(id)}`, fields.join(',')))
  if (business.id !== id) throw new Error('Place identity changed')
  return business
}

const postal = z.object({ postalAddress: z.object({
  addressLines: z.array(z.string().trim()).optional(), locality: z.string().trim().optional(),
  administrativeArea: z.string().trim().optional(), regionCode: z.string().trim().optional(),
  postalCode: z.string().trim().optional(),
}).optional() })

// Avoid guessing address components by splitting localized display text.
export async function businessImport(key: string, id: string) {
  const mask = ['id', 'displayName', 'internationalPhoneNumber', 'nationalPhoneNumber', 'websiteUri',
    'primaryTypeDisplayName', 'formattedAddress', 'postalAddress.addressLines', 'postalAddress.locality',
    'postalAddress.administrativeArea', 'postalAddress.regionCode', 'postalAddress.postalCode']
  const raw = await google(key, `/${placeId.parse(id)}`, mask.join(','))
  const business = place.parse(raw)
  if (business.id !== id) throw new Error('Place identity changed')
  const parts = postal.parse(raw).postalAddress
  const address = {
    street: parts?.addressLines?.filter(Boolean).join(', ') || business.address?.trim() || undefined,
    city: parts?.locality || undefined, state: parts?.administrativeArea || undefined,
    zipcode: parts?.postalCode || undefined, country: parts?.regionCode || undefined,
  }
  return {
    name: business.name, phone: business.phone?.trim() || undefined, website: business.website,
    industry: business.category, address: Object.values(address).some(Boolean) ? address : undefined,
  }
}
