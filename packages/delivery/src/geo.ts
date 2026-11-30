export interface LatLng {
  lat: number
  lng: number
}

const EARTH_RADIUS_KM = 6371.0088
const rad = (deg: number) => (deg * Math.PI) / 180

export function assertLatLng(p: LatLng, label = 'point'): LatLng {
  if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng) || Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180) {
    throw new RangeError(`${label}: invalid coordinates (${p.lat}, ${p.lng})`)
  }
  return p
}

/** Great-circle ("as the crow flies") distance in km. */
export function haversineKm(a: LatLng, b: LatLng): number {
  assertLatLng(a, 'from')
  assertLatLng(b, 'to')
  const dLat = rad(b.lat - a.lat)
  const dLng = rad(b.lng - a.lng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)))
}

/**
 * Streets don't go in straight lines. Multiplying the straight-line
 * distance by ~1.3 is a common, cheap approximation of the driving distance
 * when calling a routing API for every quote is too slow or too expensive.
 */
export const DEFAULT_ROAD_FACTOR = 1.3

export function estimatedRoadKm(a: LatLng, b: LatLng, roadFactor = DEFAULT_ROAD_FACTOR): number {
  if (!(roadFactor >= 1)) throw new RangeError('roadFactor must be >= 1')
  return haversineKm(a, b) * roadFactor
}

/** The `k` points closest to `origin` (optionally within `maxKm`), nearest first, with their distance. */
export function nearest<T extends LatLng>(origin: LatLng, points: T[], options: { k?: number; maxKm?: number } = {}): Array<T & { distanceKm: number }> {
  return points
    .map(p => ({ ...p, distanceKm: haversineKm(origin, p) }))
    .filter(p => options.maxKm === undefined || p.distanceKm <= options.maxKm)
    .sort((a, b) => a.distanceKm - b.distanceKm)
    .slice(0, options.k ?? points.length)
}

/**
 * Latitude/longitude box that contains every point within `radiusKm` of
 * `center`. Use it as a cheap `WHERE lat BETWEEN … AND lng BETWEEN …`
 * prefilter on an indexed table, then refine with `haversineKm`.
 */
export function boundingBox(center: LatLng, radiusKm: number): { minLat: number; maxLat: number; minLng: number; maxLng: number } {
  assertLatLng(center, 'center')
  const dLat = (radiusKm / EARTH_RADIUS_KM) * (180 / Math.PI)
  const cos = Math.cos(rad(center.lat))
  const dLng = cos < 1e-9 ? 180 : Math.min(180, dLat / cos)
  return {
    minLat: Math.max(-90, center.lat - dLat),
    maxLat: Math.min(90, center.lat + dLat),
    minLng: Math.max(-180, center.lng - dLng),
    maxLng: Math.min(180, center.lng + dLng)
  }
}

export type Vehicle = 'motorcycle' | 'car' | 'bicycle' | 'walking'

/** Average urban speeds in km/h, traffic included. Override with your own data. */
export const DEFAULT_SPEEDS_KMH: Record<Vehicle, number> = { motorcycle: 30, car: 25, bicycle: 15, walking: 5 }

/**
 * Delivery time as a range ("35–45 min"), which is what customers should
 * see: preparation plus travel, rounded up to 5 minutes, with a margin.
 */
export function estimateEta(input: {
  distanceKm: number
  vehicle?: Vehicle
  speedKmh?: number
  preparationMinutes?: number
  /** Extra width of the range, in minutes. Default 10. */
  spreadMinutes?: number
}): { minMinutes: number; maxMinutes: number } {
  if (!(input.distanceKm >= 0)) throw new RangeError('distanceKm must be >= 0')
  const speed = input.speedKmh ?? DEFAULT_SPEEDS_KMH[input.vehicle ?? 'motorcycle']
  if (!(speed > 0)) throw new RangeError('speed must be > 0')
  const travel = (input.distanceKm / speed) * 60
  const raw = (input.preparationMinutes ?? 0) + travel
  const min = Math.max(5, Math.ceil(raw / 5) * 5)
  return { minMinutes: min, maxMinutes: min + (input.spreadMinutes ?? 10) }
}
