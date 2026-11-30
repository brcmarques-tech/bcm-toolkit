import type { LatLng } from './geo.js'

export interface BrazilianAddress {
  /** CEP, digits only. */
  postalCode?: string
  street?: string
  number?: string
  complement?: string
  district?: string
  city?: string
  /** Two-letter state code (UF). */
  state?: string
}

export class AddressLookupError extends Error {
  constructor(readonly kind: 'not_found' | 'invalid' | 'unavailable', message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'AddressLookupError'
  }
}

/** Respects one request per interval. Public services such as Nominatim require it. */
export function throttle(intervalMs: number, now: () => number = Date.now, sleep = (ms: number) => new Promise(r => setTimeout(r, ms))) {
  let next = 0
  let chain: Promise<unknown> = Promise.resolve()
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(async () => {
      const wait = next - now()
      if (wait > 0) await sleep(wait)
      next = Math.max(now(), next) + intervalMs
      return fn()
    })
    chain = run.catch(() => undefined)
    return run
  }
}

/** CEP lookup through the public ViaCEP service. Fills street, district, city and state from a postal code. */
export async function lookupCep(cep: string, options: { fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<BrazilianAddress> {
  const digits = cep.replace(/\D/g, '')
  if (digits.length !== 8) throw new AddressLookupError('invalid', 'CEP must have 8 digits')
  let res: Response
  try {
    res = await (options.fetch ?? fetch)(`https://viacep.com.br/ws/${digits}/json/`, { signal: AbortSignal.timeout(options.timeoutMs ?? 8000) })
  } catch (err) {
    throw new AddressLookupError('unavailable', `ViaCEP unreachable: ${(err as Error).message}`, { cause: err })
  }
  if (res.status === 400) throw new AddressLookupError('invalid', 'CEP rejected by ViaCEP')
  if (!res.ok) throw new AddressLookupError('unavailable', `ViaCEP returned HTTP ${res.status}`)
  const data = (await res.json()) as Record<string, unknown>
  // ViaCEP answers 200 with {"erro": true} (or "true") for a well-formed CEP that doesn't exist.
  if (data.erro === true || data.erro === 'true') throw new AddressLookupError('not_found', `CEP ${digits} not found`)
  const s = (k: string) => (typeof data[k] === 'string' && data[k] ? (data[k] as string) : undefined)
  return { postalCode: digits, street: s('logradouro'), district: s('bairro'), city: s('localidade'), state: s('uf') }
}

export interface GeocodeResult extends LatLng {
  /** Which query matched: the more parts were dropped, the less precise the point. */
  precision: 'address' | 'street' | 'district' | 'city'
  displayName?: string
}

/** Turns an address into coordinates. */
export type Geocoder = (address: BrazilianAddress) => Promise<GeocodeResult>

/**
 * Geocoder backed by OpenStreetMap's Nominatim. It tries the full address
 * first and progressively drops detail (number → street → district), so an
 * address OSM doesn't know exactly still gets a usable point, labelled with
 * its precision.
 *
 * The public server's usage policy requires an identifying User-Agent and at
 * most one request per second; both are enforced here. For volume, run your
 * own Nominatim or pass another `baseUrl`.
 */
export function nominatimGeocoder(options: { userAgent: string; baseUrl?: string; fetch?: typeof fetch; countryCodes?: string; intervalMs?: number; timeoutMs?: number }): Geocoder {
  if (!options.userAgent?.trim()) throw new Error('Nominatim requires an identifying userAgent (app name and contact)')
  const http = options.fetch ?? fetch
  const base = options.baseUrl ?? 'https://nominatim.openstreetmap.org'
  const limit = throttle(options.intervalMs ?? 1000)

  const search = (q: string) =>
    limit(async () => {
      const url = `${base}/search?format=jsonv2&limit=1&countrycodes=${options.countryCodes ?? 'br'}&q=${encodeURIComponent(q)}`
      let res: Response
      try {
        res = await http(url, { headers: { 'User-Agent': options.userAgent, Accept: 'application/json' }, signal: AbortSignal.timeout(options.timeoutMs ?? 10_000) })
      } catch (err) {
        throw new AddressLookupError('unavailable', `Nominatim unreachable: ${(err as Error).message}`, { cause: err })
      }
      if (!res.ok) throw new AddressLookupError('unavailable', `Nominatim returned HTTP ${res.status}`)
      const [hit] = (await res.json()) as Array<{ lat: string; lon: string; display_name?: string }>
      return hit ? { lat: Number(hit.lat), lng: Number(hit.lon), displayName: hit.display_name } : undefined
    })

  return async address => {
    const city = [address.city, address.state].filter(Boolean).join(' - ')
    if (!city) throw new AddressLookupError('invalid', 'city is required to geocode')
    const attempts: Array<[GeocodeResult['precision'], string | undefined]> = [
      ['address', address.street && address.number ? `${address.street}, ${address.number}, ${address.district ?? ''}, ${city}` : undefined],
      ['street', address.street ? `${address.street}, ${address.district ?? ''}, ${city}` : undefined],
      ['district', address.district ? `${address.district}, ${city}` : undefined],
      ['city', city]
    ]
    for (const [precision, query] of attempts) {
      if (!query) continue
      const hit = await search(query.replace(/, ,/g, ','))
      if (hit) return { ...hit, precision }
    }
    throw new AddressLookupError('not_found', `no coordinates found for ${city}`)
  }
}
