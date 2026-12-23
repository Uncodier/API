import { z } from 'zod'
import placeTypes from './google-place-types.json'

// Google Places Text Search (New): use Table A only. Free is a response-only price.
export const priceLevels = ['PRICE_LEVEL_INEXPENSIVE', 'PRICE_LEVEL_MODERATE', 'PRICE_LEVEL_EXPENSIVE', 'PRICE_LEVEL_VERY_EXPENSIVE'] as const
export const connectors = ['J1772', 'TYPE_2', 'CHADEMO', 'CCS_COMBO_1', 'CCS_COMBO_2', 'TESLA', 'NACS',
  'UNSPECIFIED_GB_T', 'UNSPECIFIED_WALL_OUTLET', 'OTHER'] as const
export const languages = `af am ar az be bg bn bs ca cs da de el en en-AU en-GB es es-419 et eu fa fi fil fr fr-CA gl gu hi hr hu hy id is it iw ja ka kk km kn ko ky lo lt lv mk ml mn mr ms my ne nl no pa pl pt pt-BR pt-PT ro ru si sk sl sq sr sr-Latn sv sw ta te th tr uk ur uz vi zh zh-CN zh-HK zh-TW zu`.split(' ')
export const postalCode = z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9 -]{0,10}[A-Z0-9]$/)

const point = z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) }).strict()
const rectangle = z.object({ low: point, high: point }).strict().refine(({ low, high }) => {
  const width = (high.longitude - low.longitude + 360) % 360
  return high.latitude > low.latitude && width > 0 && width <= 180
})
const area = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('circle'), center: point, radius: z.number().min(0).max(50000) }).strict(),
  z.object({ mode: z.literal('bias'), rectangle }).strict(),
  z.object({ mode: z.literal('restrict'), rectangle }).strict(),
])

const routing = z.object({
  origin: point.optional(), travelMode: z.enum(['DRIVE', 'TWO_WHEELER', 'WALK', 'BICYCLE']),
  routingPreference: z.enum(['TRAFFIC_UNAWARE', 'TRAFFIC_AWARE', 'TRAFFIC_AWARE_OPTIMAL']).optional(),
  routeModifiers: z.object({ avoidTolls: z.boolean().optional(), avoidHighways: z.boolean().optional(),
    avoidFerries: z.boolean().optional(), avoidIndoor: z.boolean().optional() }).strict().optional(),
}).strict().refine(({ travelMode, routingPreference, routeModifiers: mods }) => {
  if (travelMode === 'DRIVE' || travelMode === 'TWO_WHEELER') return !mods?.avoidIndoor
  return !routingPreference && !mods?.avoidTolls && !mods?.avoidHighways && !mods?.avoidFerries &&
    (!mods?.avoidIndoor || travelMode === 'WALK')
})

const regions = new Intl.DisplayNames('en', { type: 'region', fallback: 'none' })
export const filters = z.object({
  query: z.string().trim().min(2).max(180), location: z.string().trim().max(120).optional(),
  language: z.string().refine(code => languages.includes(code)).default('en'),
  regionCode: z.string().regex(/^[A-Z]{2}$/).refine(code => /^[A-Z]{2}$/.test(code) && !!regions.of(code) && !['ZZ', 'XA', 'XB'].includes(code)).optional(),
  includedType: z.string().refine(value => placeTypes.includes(value)).optional(),
  strictTypeFiltering: z.boolean().optional(), openNow: z.boolean().optional(),
  includePureServiceAreaBusinesses: z.boolean().optional(), includeFutureOpeningBusinesses: z.boolean().optional(),
  minRating: z.number().min(0).max(5).multipleOf(0.5).optional(),
  priceLevels: z.array(z.enum(priceLevels)).min(1).max(4).optional(),
  rankPreference: z.enum(['RELEVANCE', 'DISTANCE']).optional(), pageSize: z.number().int().min(1).max(20).default(10),
  area: area.optional(), minimumChargingRateKw: z.number().finite().nonnegative().optional(),
  connectorTypes: z.array(z.enum(connectors)).min(1).max(connectors.length).optional(),
  polyline: z.string().min(4).max(3000).regex(/^[?-~]+$/).optional(), routing: routing.optional(),
}).strict()

export type BusinessFilters = z.infer<typeof filters>
export function validCombination(value: BusinessFilters) {
  return (!value.strictTypeFiltering || !!value.includedType) &&
    (!value.routing || !!value.routing.origin || !!value.polyline)
}
