/**
 * Delivery fee rules, evaluated in integer cents. Every quote explains
 * itself (`breakdown`), so the checkout can show why a fee is what it is
 * and support can answer "why did I pay R$ 9,50?".
 */
export interface FeeRules {
  /** Fixed part of every paid delivery. */
  baseCents?: number
  /** Charged per km beyond `includedKm`. */
  perKmCents?: number
  /** Kilometres covered by the base price. */
  includedKm?: number
  /**
   * Distance bands instead of (or on top of) the per-km price: the first
   * band whose `upToKm` covers the distance sets the fee. Bands must be in
   * ascending order.
   */
  bands?: Array<{ upToKm: number; feeCents: number }>
  /** Deliveries farther than this are refused. */
  maxDistanceKm?: number
  /** Orders below this subtotal are refused (shown to the customer as "minimum order"). */
  minimumOrderCents?: number
  /** Free delivery when the subtotal reaches this value. */
  freeAboveCents?: number
  /** The store always pays for delivery. */
  alwaysFree?: boolean
  /** Round the fee up to a multiple of this (e.g. 50 → R$ 7,30 becomes R$ 7,50). */
  roundUpToCents?: number
  /** Never charge less than this for a paid delivery. */
  minimumFeeCents?: number
  /** Never charge more than this. */
  maximumFeeCents?: number
}

export type FeeQuote =
  | {
      ok: true
      feeCents: number
      free: boolean
      /** Human-readable steps, in the order they were applied. */
      breakdown: string[]
    }
  | { ok: false; reason: 'below_minimum_order'; minimumOrderCents: number; missingCents: number }
  | { ok: false; reason: 'out_of_range'; maxDistanceKm: number; distanceKm: number }

function cents(value: number | undefined, label: string): number {
  if (value === undefined) return 0
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${label} must be a non-negative integer of cents`)
  return value
}

export function validateRules(rules: FeeRules): FeeRules {
  for (const key of ['baseCents', 'perKmCents', 'minimumOrderCents', 'freeAboveCents', 'roundUpToCents', 'minimumFeeCents', 'maximumFeeCents'] as const) {
    cents(rules[key], key)
  }
  for (const key of ['includedKm', 'maxDistanceKm'] as const) {
    const v = rules[key]
    if (v !== undefined && !(v >= 0)) throw new RangeError(`${key} must be >= 0`)
  }
  let last = -Infinity
  for (const band of rules.bands ?? []) {
    if (!(band.upToKm > last)) throw new RangeError('bands must be in ascending order of upToKm')
    cents(band.feeCents, 'band feeCents')
    last = band.upToKm
  }
  if (rules.minimumFeeCents !== undefined && rules.maximumFeeCents !== undefined && rules.minimumFeeCents > rules.maximumFeeCents) {
    throw new RangeError('minimumFeeCents is greater than maximumFeeCents')
  }
  return rules
}

const brl = (c: number) => `R$ ${(c / 100).toFixed(2).replace('.', ',')}`

export function quoteDeliveryFee(input: { subtotalCents: number; distanceKm: number; rules: FeeRules }): FeeQuote {
  const { rules } = input
  validateRules(rules)
  const subtotal = cents(input.subtotalCents, 'subtotalCents')
  if (!(input.distanceKm >= 0)) throw new RangeError('distanceKm must be >= 0')
  const km = input.distanceKm

  if (rules.minimumOrderCents && subtotal < rules.minimumOrderCents) {
    return { ok: false, reason: 'below_minimum_order', minimumOrderCents: rules.minimumOrderCents, missingCents: rules.minimumOrderCents - subtotal }
  }
  if (rules.maxDistanceKm !== undefined && km > rules.maxDistanceKm) {
    return { ok: false, reason: 'out_of_range', maxDistanceKm: rules.maxDistanceKm, distanceKm: km }
  }
  if (rules.alwaysFree) return { ok: true, feeCents: 0, free: true, breakdown: ['free delivery offered by the store'] }
  if (rules.freeAboveCents && subtotal >= rules.freeAboveCents) {
    return { ok: true, feeCents: 0, free: true, breakdown: [`free delivery for orders from ${brl(rules.freeAboveCents)}`] }
  }

  const breakdown: string[] = []
  let fee = 0
  const band = rules.bands?.find(b => km <= b.upToKm)
  if (rules.bands?.length) {
    if (!band) {
      const lastBand = rules.bands[rules.bands.length - 1]!
      return { ok: false, reason: 'out_of_range', maxDistanceKm: lastBand.upToKm, distanceKm: km }
    }
    fee += band.feeCents
    breakdown.push(`up to ${band.upToKm} km: ${brl(band.feeCents)}`)
  }
  if (rules.baseCents) {
    fee += rules.baseCents
    breakdown.push(`base: ${brl(rules.baseCents)}`)
  }
  if (rules.perKmCents) {
    const billableKm = Math.max(0, km - (rules.includedKm ?? 0))
    // Round the distance to 0.1 km before multiplying, so the breakdown and the total agree.
    const tenths = Math.ceil(Math.round(billableKm * 1000) / 100)
    const perKm = Math.round((tenths * rules.perKmCents) / 10)
    fee += perKm
    breakdown.push(`${(tenths / 10).toFixed(1)} km × ${brl(rules.perKmCents)}${rules.includedKm ? ` (first ${rules.includedKm} km included)` : ''}: ${brl(perKm)}`)
  }
  if (rules.roundUpToCents && fee % rules.roundUpToCents !== 0) {
    fee = Math.ceil(fee / rules.roundUpToCents) * rules.roundUpToCents
    breakdown.push(`rounded up to ${brl(fee)}`)
  }
  if (rules.minimumFeeCents && fee < rules.minimumFeeCents) {
    fee = rules.minimumFeeCents
    breakdown.push(`minimum fee: ${brl(fee)}`)
  }
  if (rules.maximumFeeCents !== undefined && fee > rules.maximumFeeCents) {
    fee = rules.maximumFeeCents
    breakdown.push(`capped at ${brl(fee)}`)
  }
  return { ok: true, feeCents: fee, free: fee === 0, breakdown }
}
