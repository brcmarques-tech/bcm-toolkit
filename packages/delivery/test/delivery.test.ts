import { describe, expect, it } from 'vitest'

import {
  AddressLookupError,
  boundingBox,
  estimateEta,
  estimatedRoadKm,
  haversineKm,
  lookupCep,
  nearest,
  nominatimGeocoder,
  quoteDeliveryFee,
  throttle,
  validateRules
} from '../src/index.js'

const SE = { lat: -23.5505, lng: -46.6333 } // Praça da Sé, São Paulo
const RIO = { lat: -22.9068, lng: -43.1729 }

describe('geo', () => {
  it('computes great-circle distances', () => {
    expect(haversineKm({ lat: 0, lng: 0 }, { lat: 0, lng: 1 })).toBeCloseTo(111.195, 2)
    expect(haversineKm(SE, RIO)).toBeGreaterThan(355)
    expect(haversineKm(SE, RIO)).toBeLessThan(362)
    expect(haversineKm(SE, SE)).toBe(0)
    expect(estimatedRoadKm({ lat: 0, lng: 0 }, { lat: 0, lng: 1 })).toBeCloseTo(144.55, 1)
    expect(() => haversineKm({ lat: 91, lng: 0 }, SE)).toThrow(RangeError)
  })

  it('finds the nearest points within a radius', () => {
    const stores = [
      { id: 'paulista', lat: -23.5614, lng: -46.6559 },
      { id: 'rio', ...RIO },
      { id: 'liberdade', lat: -23.5587, lng: -46.6347 }
    ]
    expect(nearest(SE, stores, { maxKm: 10 }).map(s => s.id)).toEqual(['liberdade', 'paulista'])
    expect(nearest(SE, stores, { k: 1 })[0]).toMatchObject({ id: 'liberdade' })
  })

  it('builds a bounding box that contains every point of the radius', () => {
    const box = boundingBox(SE, 5)
    for (const bearing of [0, 90, 180, 270]) {
      const r = (bearing * Math.PI) / 180
      const p = { lat: SE.lat + (4.99 / 111.195) * Math.cos(r), lng: SE.lng + (4.99 / (111.195 * Math.cos((SE.lat * Math.PI) / 180))) * Math.sin(r) }
      expect(haversineKm(SE, p)).toBeLessThan(5)
      expect(p.lat >= box.minLat && p.lat <= box.maxLat && p.lng >= box.minLng && p.lng <= box.maxLng).toBe(true)
    }
  })

  it('estimates delivery time as a rounded range', () => {
    expect(estimateEta({ distanceKm: 5, vehicle: 'motorcycle', preparationMinutes: 15 })).toEqual({ minMinutes: 25, maxMinutes: 35 })
    expect(estimateEta({ distanceKm: 0.2, vehicle: 'walking' })).toEqual({ minMinutes: 5, maxMinutes: 15 })
    expect(() => estimateEta({ distanceKm: 1, speedKmh: 0 })).toThrow(RangeError)
  })
})

describe('quoteDeliveryFee', () => {
  const rules = { baseCents: 500, perKmCents: 150, includedKm: 2, freeAboveCents: 10_000, minimumOrderCents: 2_000, maxDistanceKm: 10 }

  it('charges base plus distance beyond the included km, in cents, and explains it', () => {
    const q = quoteDeliveryFee({ subtotalCents: 5_000, distanceKm: 5.04, rules })
    expect(q).toEqual({ ok: true, feeCents: 965, free: false, breakdown: ['base: R$ 5,00', '3.1 km × R$ 1,50 (first 2 km included): R$ 4,65'] })
  })

  it('applies free delivery, minimum order and maximum distance', () => {
    expect(quoteDeliveryFee({ subtotalCents: 10_000, distanceKm: 5, rules })).toMatchObject({ ok: true, feeCents: 0, free: true })
    expect(quoteDeliveryFee({ subtotalCents: 1_500, distanceKm: 5, rules })).toEqual({ ok: false, reason: 'below_minimum_order', minimumOrderCents: 2_000, missingCents: 500 })
    expect(quoteDeliveryFee({ subtotalCents: 5_000, distanceKm: 10.5, rules })).toMatchObject({ ok: false, reason: 'out_of_range' })
    expect(quoteDeliveryFee({ subtotalCents: 5_000, distanceKm: 5, rules: { ...rules, alwaysFree: true } })).toMatchObject({ feeCents: 0, free: true })
  })

  it('supports distance bands, rounding and fee limits', () => {
    const banded = { bands: [{ upToKm: 3, feeCents: 500 }, { upToKm: 6, feeCents: 800 }] }
    expect(quoteDeliveryFee({ subtotalCents: 1, distanceKm: 3, rules: banded })).toMatchObject({ feeCents: 500 })
    expect(quoteDeliveryFee({ subtotalCents: 1, distanceKm: 3.01, rules: banded })).toMatchObject({ feeCents: 800 })
    expect(quoteDeliveryFee({ subtotalCents: 1, distanceKm: 7, rules: banded })).toMatchObject({ ok: false, reason: 'out_of_range', maxDistanceKm: 6 })

    expect(quoteDeliveryFee({ subtotalCents: 1, distanceKm: 1.2, rules: { perKmCents: 250, roundUpToCents: 50 } })).toMatchObject({ feeCents: 300 })
    expect(quoteDeliveryFee({ subtotalCents: 1, distanceKm: 0.5, rules: { perKmCents: 100, minimumFeeCents: 400 } })).toMatchObject({ feeCents: 400 })
    expect(quoteDeliveryFee({ subtotalCents: 1, distanceKm: 40, rules: { perKmCents: 100, maximumFeeCents: 2_500 } })).toMatchObject({ feeCents: 2_500 })
  })

  it('never produces fractional cents, whatever the distance', () => {
    for (let km = 0; km < 15; km += 0.137) {
      const q = quoteDeliveryFee({ subtotalCents: 3_000, distanceKm: km, rules: { baseCents: 399, perKmCents: 137, includedKm: 1.5 } })
      expect(q.ok && Number.isSafeInteger(q.feeCents)).toBe(true)
    }
  })

  it('rejects invalid rules', () => {
    expect(() => validateRules({ baseCents: 5.5 })).toThrow(RangeError)
    expect(() => validateRules({ bands: [{ upToKm: 5, feeCents: 1 }, { upToKm: 3, feeCents: 1 }] })).toThrow(/ascending/)
    expect(() => validateRules({ minimumFeeCents: 10, maximumFeeCents: 5 })).toThrow(RangeError)
  })
})

describe('address lookup', () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

  it('looks up a CEP and distinguishes not found from invalid', async () => {
    const ok = (async () => json({ cep: '01001-000', logradouro: 'Praça da Sé', bairro: 'Sé', localidade: 'São Paulo', uf: 'SP', complemento: '' })) as unknown as typeof fetch
    expect(await lookupCep('01001-000', { fetch: ok })).toEqual({ postalCode: '01001000', street: 'Praça da Sé', district: 'Sé', city: 'São Paulo', state: 'SP' })
    const missing = (async () => json({ erro: 'true' })) as unknown as typeof fetch
    await expect(lookupCep('99999999', { fetch: missing })).rejects.toMatchObject({ kind: 'not_found' })
    await expect(lookupCep('123', { fetch: ok })).rejects.toMatchObject({ kind: 'invalid' })
  })

  it('geocodes with progressively less precise queries and an identifying User-Agent', async () => {
    const queries: string[] = []
    const agents: string[] = []
    const fake = (async (url: string, init: RequestInit) => {
      const q = new URL(url).searchParams.get('q')!
      queries.push(q)
      agents.push((init.headers as Record<string, string>)['User-Agent']!)
      return json(q.startsWith('Sé,') ? [{ lat: '-23.55', lon: '-46.63', display_name: 'Sé, São Paulo' }] : [])
    }) as unknown as typeof fetch
    const geocode = nominatimGeocoder({ userAgent: 'my-app/1.0 (dev@example.com)', fetch: fake, intervalMs: 0 })

    const result = await geocode({ street: 'Rua Inexistente', number: '10', district: 'Sé', city: 'São Paulo', state: 'SP' })

    expect(result).toEqual({ lat: -23.55, lng: -46.63, displayName: 'Sé, São Paulo', precision: 'district' })
    expect(queries).toEqual(['Rua Inexistente, 10, Sé, São Paulo - SP', 'Rua Inexistente, Sé, São Paulo - SP', 'Sé, São Paulo - SP'])
    expect(new Set(agents)).toEqual(new Set(['my-app/1.0 (dev@example.com)']))
    expect(() => nominatimGeocoder({ userAgent: ' ' })).toThrow(/userAgent/)
    await expect(geocode({ street: 'x' })).rejects.toBeInstanceOf(AddressLookupError)
  })

  it('spaces requests to respect rate limits', async () => {
    let t = 0
    const sleeps: number[] = []
    const limit = throttle(1000, () => t, async ms => {
      sleeps.push(ms)
      t += ms
    })
    await Promise.all([limit(async () => 1), limit(async () => 2), limit(async () => 3)])
    expect(sleeps).toEqual([1000, 1000])
  })
})
